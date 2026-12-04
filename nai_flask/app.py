# -*- coding: utf-8 -*-
"""NovelAI 本地精简版 Flask API。"""

from __future__ import annotations

import copy
import base64
import binascii
import json
import ipaddress
import logging
import math
import os
import re
import sqlite3
import socket
import secrets
import string
import threading
import time
import uuid
from io import BytesIO
from contextlib import contextmanager
from datetime import datetime, timezone
from functools import wraps
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

from flask import (
    Flask,
    Response,
    current_app,
    g,
    has_request_context,
    jsonify,
    request,
    send_file,
)
from werkzeug.exceptions import RequestEntityTooLarge
from PIL import Image as PillowImage, UnidentifiedImageError

from api_utils.custom_errors import ExposableError
from api_utils.account_change import (
    AccountChangeCoordinator,
    CredentialChangeError,
    CredentialChangeRejected,
    CredentialChangeUncertain,
    RecoveryJournal,
)
from api_utils.local_store import LocalJsonStore, LocalStoreError
from api_utils.notebook import NotebookValidationError, validate_groups, validate_note_groups
from api_utils.reference_store import ReferenceStore
from api_utils.local_image_library import LocalImageLibrary
from api_utils.gallery_search import search_images, list_collections, create_collection, delete_collection
from api_utils.image_versions import validate_version_editor
from api_utils.local_inference import LocalInference
from api_utils.comic_planner import ComicPlanError, plan_comic
from api_utils.comic_llm import (
    ComicLLMKeyStore, PROVIDER_URLS, validate_llm_settings, validate_llm_configuration,
    llm_key_identity, select_llm_provider, complete_custom_llm,
)
from api_utils.migrate_reference_library import migrate_reference_library
from api_utils.image_validation import validate_base64_image, validate_generation_images
from api_utils.novelai_client import NovelAIClient, NovelAIUpstreamError
from api_utils.prompt_tags import TAG_DATABASE, normalize_tag
from api_utils.novelai_payload_builder import (
    ALL_MODELS,
    DIRECTOR_REFERENCE_PARAM_KEYS,
    NOVELAI_MAX_COST_PER_IMAGE,
    VIBE_PARAM_KEYS,
    V5_MODEL_FAMILY,
    V5_MODELS,
    build_novelai_payload,
    estimate_novelai_image_tool,
)


BASE_DIR = Path(__file__).resolve().parent
MUTATING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
DIRECTOR_TOOLS = frozenset({"lineart", "sketch", "declutter", "emotion", "colorize"})
IMAGE_ENDPOINT_LOG_NAMES = {
    "generate_image": "generate",
    "augment_image": "augment",
    "upscale_image": "upscale",
}
TRUSTED_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
LAN_IPV4_NETWORKS = tuple(ipaddress.ip_network(value) for value in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
LOCAL_CONFIG_KEYS = frozenset({
    "port",
    "data_dir",
    "upstream_timeout_seconds",
    "allow_lan",
    "inference_models_dir",
    "inference_device",
    "inference_threads",
})


def _filter_normal_waitress_queue_depth(record: logging.LogRecord) -> bool:
    """只隐藏 Waitress 在线程刚被占用时产生的 depth=1 噪音。"""

    return record.getMessage() != "Task queue depth is 1"


def _configure_runtime_logging() -> None:
    """配置本地 CMD 可读的单一标准日志管线。"""

    raw_level = os.getenv("NOVELAI_LOCAL_LOG_LEVEL", "INFO").strip().upper()
    log_level = getattr(logging, raw_level, logging.INFO)
    if not isinstance(log_level, int):
        log_level = logging.INFO
    logging.basicConfig(
        level=log_level,
        format=(
            "%(asctime)s level=%(levelname)s role=local pid=%(process)d "
            "thread=%(threadName)s logger=%(name)s %(message)s"
        ),
    )
    logging.getLogger().setLevel(log_level)
    logging.getLogger("waitress").setLevel(logging.INFO)
    queue_logger = logging.getLogger("waitress.queue")
    if _filter_normal_waitress_queue_depth not in queue_logger.filters:
        queue_logger.addFilter(_filter_normal_waitress_queue_depth)


_configure_runtime_logging()


def _safe_traceback_frames(error: Exception) -> str:
    """保留异常调用位置，同时省略可能包含凭据的异常消息和源码行。"""

    frames = []
    traceback_frame = error.__traceback__
    while traceback_frame is not None:
        code = traceback_frame.tb_frame.f_code
        frames.append(
            f"{Path(code.co_filename).name}:{traceback_frame.tb_lineno}:{code.co_name}"
        )
        traceback_frame = traceback_frame.tb_next
    return " > ".join(frames[-8:]) or "-"


class ApiError(Exception):
    """表示可安全公开的本地 API 业务错误。"""

    def __init__(
        self,
        message: str,
        status_code: int = 400,
        code: str = "INVALID_REQUEST",
        extra: dict[str, Any] | None = None,
        uncertain: bool = False,
    ) -> None:
        """初始化稳定错误码、状态码和可选响应字段。"""

        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.code = code
        self.extra = extra or {}
        self.uncertain = bool(uncertain)


def load_local_config(path: str | os.PathLike[str] | None = None) -> dict[str, Any]:
    """
    读取本地版非敏感运行配置。

    Args:
        path: 可选配置路径；未提供时只尝试当前后端目录的 config.local.json。

    Returns:
        配置字典；文件不存在时返回空字典。
    """

    config_path = Path(path) if path is not None else BASE_DIR / "config.local.json"
    if not config_path.exists():
        return {}
    with config_path.open("r", encoding="utf-8") as file:
        config = json.load(file)
    if not isinstance(config, dict):
        raise ValueError("Local config must contain a JSON object.")
    unknown_keys = set(config) - LOCAL_CONFIG_KEYS
    if unknown_keys:
        raise ValueError("Local config contains unsupported fields.")
    if "allow_lan" in config and not isinstance(config["allow_lan"], bool):
        raise ValueError("allow_lan must be a JSON boolean.")
    return config


def discover_lan_ipv4_addresses() -> list[str]:
    """
    枚举本机已配置的 RFC1918 IPv4 地址，供访问白名单和启动器链接共用。

    Returns:
        去重并按地址排序的私网 IPv4；不含公网、198.18/15 VPN 测试地址或回环。
    """
    addresses = set()
    try:
        interfaces = socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)
    except socket.gaierror as exc:
        raise ValueError("Could not detect this computer's LAN IPv4 addresses. Connect to the local network or disable allow_lan.") from exc
    for result in interfaces:
        address = ipaddress.IPv4Address(result[4][0])
        if any(address in network for network in LAN_IPV4_NETWORKS):
            addresses.add(address)
    return [str(address) for address in sorted(addresses)]


def _error_response(error: ApiError | NovelAIUpstreamError) -> tuple[Response, int]:
    """构建不含内部诊断或上游正文的稳定 JSON 错误。"""

    uncertain = (
        error.status_code >= 500
        if isinstance(error, NovelAIUpstreamError)
        else error.uncertain
    )
    payload = {
        "success": False,
        "error": error.message,
        "code": error.code,
        "certain": not uncertain,
        "uncertain": uncertain,
        "correlation_id": _request_correlation_id(),
    }
    payload.update(getattr(error, "extra", {}) or {})
    return jsonify(payload), int(error.status_code)


def _request_json() -> dict[str, Any]:
    """读取必须为 JSON 对象的请求正文。"""

    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        raise ApiError("The request body must be a JSON object.")
    return payload


def _origin_is_allowed(origin: str, allowed_origins: set[str]) -> bool:
    """按完整 scheme、host 与 port 比较浏览器 Origin。"""

    try:
        parsed = urlsplit(origin)
    except ValueError:
        return False
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return False
    if parsed.username is not None or parsed.password is not None or parsed.path or parsed.query or parsed.fragment:
        return False
    normalized = f"{parsed.scheme}://{parsed.netloc}".rstrip("/")
    return normalized in allowed_origins


def _current_session() -> tuple[str | None, dict[str, Any] | None]:
    """读取当前 opaque Cookie 对应的内存会话并执行闲置过期。"""

    app = current_app
    session_id = request.cookies.get(app.config["SESSION_COOKIE_NAME"])
    if not session_id:
        g.request_authenticated = False
        g.request_login_mode = "none"
        return None, None
    now = time.monotonic()
    with app.extensions["session_lock"]:
        entry = app.extensions["local_sessions"].get(session_id)
        if entry is None:
            g.request_authenticated = False
            g.request_login_mode = "none"
            return None, None
        if now - entry["last_used_at"] > app.config["SESSION_TTL_SECONDS"]:
            app.extensions["local_sessions"].pop(session_id, None)
            _clear_session_batches(app, session_id)
            g.request_authenticated = False
            g.request_login_mode = "none"
            return None, None
        entry["last_used_at"] = now
        g.request_authenticated = bool(entry["token"])
        g.request_login_mode = entry["login_mode"]
        return session_id, entry


def _clear_session_batches(app: Flask, session_id: str) -> None:
    """只清理指定会话的内存批次状态。"""

    with app.extensions["batch_lock"]:
        for batch_id, state in list(app.extensions["batch_states"].items()):
            if state["owner"] == session_id:
                app.extensions["batch_states"].pop(batch_id, None)


def _prune_batch_states_locked(app: Flask) -> None:
    """移除长时间无活动的批次，避免浏览器异常退出后永久阻断新请求。"""

    now = app.config["MONOTONIC_CLOCK"]()
    ttl = app.config["BATCH_STATE_TTL_SECONDS"]
    for batch_id, state in list(app.extensions["batch_states"].items()):
        if now - state.get("updated_at", now) > ttl:
            app.extensions["batch_states"].pop(batch_id, None)


def _delete_session(session_id: str | None) -> None:
    """删除一个内存会话及其批次状态。"""

    if not session_id:
        return
    app = current_app
    with app.extensions["session_lock"]:
        app.extensions["local_sessions"].pop(session_id, None)
    _clear_session_batches(app, session_id)
    if has_request_context():
        g.request_authenticated = False
        g.request_login_mode = "none"


def _set_session_cookie(response: Response, session_id: str) -> None:
    """把随机 opaque 会话 ID 写入 HttpOnly Cookie。"""

    response.set_cookie(
        current_app.config["SESSION_COOKIE_NAME"],
        session_id,
        httponly=True,
        secure=bool(current_app.config["SESSION_COOKIE_SECURE"]),
        samesite="Strict",
        path="/",
    )


def _expire_session_cookie(response: Response) -> None:
    """让浏览器立即移除本地会话 Cookie。"""

    response.delete_cookie(
        current_app.config["SESSION_COOKIE_NAME"],
        path="/",
        secure=bool(current_app.config["SESSION_COOKIE_SECURE"]),
        samesite="Strict",
    )


def session_required(*, csrf: bool = False, allow_guest: bool = False) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """
    要求路由具有有效内存会话，并可额外校验 CSRF。

    Args:
        allow_guest: 本地工作区接口允许未绑定官方账号的浏览器会话。
        csrf: 是否要求 X-CSRF-Token 与内存会话完全匹配。

    Returns:
        Flask 路由装饰器。
    """

    def decorator(function: Callable[..., Any]) -> Callable[..., Any]:
        @wraps(function)
        def wrapped(*args: Any, **kwargs: Any) -> Any:
            session_id, entry = _current_session()
            if entry is None or (not allow_guest and not entry["token"]):
                raise ApiError("Authentication is required.", 401, "AUTH_REQUIRED")
            if csrf:
                supplied = request.headers.get("X-CSRF-Token", "")
                expected = entry["csrf_token"]
                if not supplied or not secrets.compare_digest(supplied, expected):
                    raise ApiError("The CSRF token is invalid.", 403, "CSRF_INVALID")
            g.local_session_id = session_id
            g.local_session = entry
            g.request_authenticated = bool(entry["token"])
            g.request_login_mode = entry["login_mode"]
            return function(*args, **kwargs)

        return wrapped

    return decorator


def _number_or_none(value: Any) -> int | float | None:
    """只保留有限数值，并明确排除 bool。"""

    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(float(value)):
        return None
    return value


def _build_account_snapshot(
    raw_snapshot: dict[str, Any],
    login_mode: str,
    fallback_email: str | None = None,
) -> dict[str, Any]:
    """将官方 information/subscription 收敛为稳定且不补零的本地契约。"""

    raw_information = raw_snapshot.get("information")
    raw_subscription = raw_snapshot.get("subscription")
    if not isinstance(raw_information, dict) or not isinstance(raw_subscription, dict):
        raise NovelAIUpstreamError(
            "NovelAI returned an invalid account response.",
            502,
            "NOVELAI_INVALID_RESPONSE",
        )

    training = raw_subscription.get("trainingStepsLeft")
    if not isinstance(training, dict):
        training = {}
    fixed = _number_or_none(training.get("fixedTrainingStepsLeft"))
    purchased = _number_or_none(training.get("purchasedTrainingSteps"))
    total = fixed + purchased if fixed is not None and purchased is not None else None

    usage = raw_subscription.get("usage")
    if not isinstance(usage, dict):
        usage = {}
    raw_is_negative = usage.get("isNegative")
    available = not raw_is_negative if isinstance(raw_is_negative, bool) else None

    return {
        "auth": {
            "login_mode": login_mode,
            "can_manage_credentials": login_mode == "password",
        },
        "information": {
            "email": raw_information.get("plainTextEmail") or fallback_email,
            "email_verified": raw_information.get("emailVerified"),
            "account_created_at": raw_information.get("accountCreatedAt"),
            "trial_activated": raw_information.get("trialActivated"),
            "trial_actions_left": raw_information.get("trialActionsLeft"),
            "trial_images_left": raw_information.get("trialImagesLeft"),
            "ban_status": raw_information.get("banStatus", raw_information.get("banned")),
            "ban_message": raw_information.get("banMessage"),
        },
        "subscription": {
            "tier": raw_subscription.get("tier"),
            "active": raw_subscription.get("active"),
            "expires_at": raw_subscription.get("expiresAt"),
            "is_grace_period": raw_subscription.get("isGracePeriod"),
        },
        "anlas": {
            "fixed": fixed,
            "purchased": purchased,
            "total": total,
        },
        "v5": {
            "percent": _number_or_none(usage.get("percent")),
            "is_negative": raw_is_negative if isinstance(raw_is_negative, bool) else None,
            "available": available,
            "time_until_next_percent": _number_or_none(usage.get("timeUntilNextPercent")),
        },
        "refreshed_at": datetime.now(timezone.utc).isoformat(),
        "stale": False,
    }


def _refresh_account_snapshot(
    entry: dict[str, Any],
    *,
    preserve_success_on_unauthorized: bool = False,
) -> dict[str, Any]:
    """刷新账户快照；失败时按调用场景保留 last-good。"""

    started_at = time.perf_counter()
    correlation_id = _request_correlation_id()
    try:
        raw_snapshot = current_app.extensions["novelai_client"].account_snapshot(entry["token"])
        snapshot = _build_account_snapshot(
            raw_snapshot,
            entry["login_mode"],
            entry.get("account_email"),
        )
        entry["account_snapshot"] = snapshot
        entry["last_snapshot"] = copy.deepcopy(snapshot)
        current_app.logger.info(
            "event=account_refresh result=success stale=false login_mode=%s "
            "elapsed_ms=%.2f correlation_id=%s",
            entry["login_mode"],
            (time.perf_counter() - started_at) * 1000,
            correlation_id,
        )
        return snapshot
    except NovelAIUpstreamError as exc:
        if exc.status_code == 401 and not preserve_success_on_unauthorized:
            current_app.logger.warning(
                "event=account_refresh result=failed stale=false login_mode=%s "
                "error_code=%s certain=true elapsed_ms=%.2f correlation_id=%s",
                entry["login_mode"],
                exc.code,
                (time.perf_counter() - started_at) * 1000,
                correlation_id,
            )
            raise
        snapshot = copy.deepcopy(entry["last_snapshot"])
        snapshot["stale"] = True
        entry["account_snapshot"] = snapshot
        if exc.status_code == 401:
            entry["refresh_unauthorized"] = True
        current_app.logger.warning(
            "event=account_refresh result=stale stale=true login_mode=%s "
            "error_code=%s certain=%s elapsed_ms=%.2f correlation_id=%s",
            entry["login_mode"],
            exc.code,
            str(exc.status_code < 500).lower(),
            (time.perf_counter() - started_at) * 1000,
            correlation_id,
        )
        return snapshot


def _operation_json_response(
    payload: dict[str, Any],
    entry: dict[str, Any],
    session_id: str,
) -> Response:
    """返回已成功的操作结果，并在余额刷新 401 后清理会话 Cookie。"""

    response = jsonify(payload)
    if entry.pop("refresh_unauthorized", False):
        _delete_session(session_id)
        _expire_session_cookie(response)
    return response


def _create_session(
    token: str,
    account_snapshot: dict[str, Any],
    *,
    login_mode: str,
    account_email: str | None = None,
) -> tuple[str, dict[str, Any]]:
    """创建只存在于当前进程内存中的 opaque 会话。"""

    session_id = secrets.token_urlsafe(32)
    now = time.monotonic()
    entry = {
        "token": token,
        "csrf_token": secrets.token_urlsafe(32),
        "account_snapshot": copy.deepcopy(account_snapshot),
        "last_snapshot": copy.deepcopy(account_snapshot),
        "login_mode": login_mode,
        "account_email": account_email or account_snapshot.get("information", {}).get("email"),
        "created_at": now,
        "last_used_at": now,
    }
    with current_app.extensions["session_lock"]:
        current_app.extensions["local_sessions"][session_id] = entry
    return session_id, entry


def _parse_batch_metadata(payload: dict[str, Any]) -> tuple[str | None, int, int | None]:
    """从请求中移除并校验批次 ID、索引与固定总张数。"""

    batch_id = payload.pop("batch_id", None)
    index = payload.pop("index", None)
    batch_size = payload.pop("batch_size", None)
    if batch_id is None and index is None and batch_size is None:
        return None, 0, None
    if not isinstance(batch_id, str) or not batch_id.strip() or len(batch_id) > 128:
        raise ApiError("batch_id must be a non-empty string of at most 128 characters.")
    if (
        isinstance(batch_size, bool)
        or not isinstance(batch_size, int)
        or not 1 <= batch_size <= 8
    ):
        raise ApiError("batch_size must be an integer between 1 and 8.")
    if (
        isinstance(index, bool)
        or not isinstance(index, int)
        or not 0 <= index < batch_size
    ):
        raise ApiError("index must be within the declared batch_size.")
    return batch_id.strip(), index, batch_size


@contextmanager
def _image_operation(
    session_id: str,
    batch_id: str | None,
    index: int,
    batch_size: int | None,
):
    """串行化图像请求，并对显式批次执行顺序与十五秒间隔约束。"""

    app = current_app._get_current_object()
    operation_lock = app.extensions["image_operation_lock"]
    operation_name = IMAGE_ENDPOINT_LOG_NAMES.get(request.endpoint or "", "image")
    correlation_id = _request_correlation_id()
    if not operation_lock.acquire(blocking=False):
        app.logger.warning(
            "event=image_batch_result operation=%s result=busy batched=%s index=%d "
            "batch_size=%s error_code=IMAGE_OPERATION_BUSY certain=true correlation_id=%s",
            operation_name,
            str(batch_id is not None).lower(),
            index,
            batch_size if batch_size is not None else "-",
            correlation_id,
        )
        raise ApiError(
            "Another image operation is still running.",
            409,
            "IMAGE_OPERATION_BUSY",
        )

    completed = False
    operation_started = False
    try:
        with app.extensions["batch_lock"]:
            _prune_batch_states_locked(app)
            state = None
            if batch_id is not None:
                state = app.extensions["batch_states"].get(batch_id)
                if state is None:
                    if index != 0:
                        raise ApiError(
                            "A new batch must start at index 0.",
                            409,
                            "BATCH_OUT_OF_ORDER",
                        )
                    if any(
                        existing["terminal"] is None and not existing["cancelled"]
                        for existing in app.extensions["batch_states"].values()
                    ):
                        raise ApiError(
                            "Another image batch is still active.",
                            409,
                            "IMAGE_BATCH_ACTIVE",
                        )
                    state = {
                        "owner": session_id,
                        "next_index": 0,
                        "next_allowed_at": float("-inf"),
                        "cancelled": False,
                        "terminal": None,
                        "batch_size": batch_size,
                        "updated_at": app.config["MONOTONIC_CLOCK"](),
                    }
                    app.extensions["batch_states"][batch_id] = state
                if state["owner"] != session_id:
                    raise ApiError(
                        "This batch_id belongs to another local session.",
                        409,
                        "BATCH_OWNER_MISMATCH",
                    )
                if state["cancelled"]:
                    raise ApiError("The image batch was cancelled.", 409, "BATCH_CANCELLED")
                if state["terminal"] is not None:
                    raise ApiError(
                        "The image batch has already reached a terminal state.",
                        409,
                        "BATCH_TERMINAL",
                        {"batch_status": state["terminal"]},
                    )
                if state.get("batch_size") != batch_size:
                    raise ApiError(
                        "batch_size must remain unchanged within a batch.",
                        409,
                        "BATCH_SIZE_MISMATCH",
                    )
                if index != state["next_index"]:
                    raise ApiError(
                        f"The next batch index must be {state['next_index']}.",
                        409,
                        "BATCH_OUT_OF_ORDER",
                        {"expected_index": state["next_index"]},
                    )
                remaining = state["next_allowed_at"] - app.config["MONOTONIC_CLOCK"]()
                if remaining > 0:
                    raise ApiError(
                        "Please wait before starting the next image in this batch.",
                        429,
                        "IMAGE_INTERVAL_ACTIVE",
                        {"retry_after": round(remaining, 3)},
                    )
        operation_started = True
        app.logger.info(
            "event=image_batch_start operation=%s batched=%s index=%d batch_size=%s "
            "correlation_id=%s",
            operation_name,
            str(batch_id is not None).lower(),
            index,
            batch_size if batch_size is not None else "-",
            correlation_id,
        )
        yield
        completed = True
    except Exception as error:
        if operation_started and batch_id is not None:
            with app.extensions["batch_lock"]:
                state = app.extensions["batch_states"].get(batch_id)
                if state is not None and not state["cancelled"]:
                    # 首次发送失败后批次立即终止，调用方不得自动重放同一 index。
                    state["terminal"] = "failed"
                    state["updated_at"] = app.config["MONOTONIC_CLOCK"]()
        error_code = getattr(error, "code", "INTERNAL_ERROR")
        certain = not (
            isinstance(error, NovelAIUpstreamError) and error.status_code >= 500
        ) and not (isinstance(error, ApiError) and error.uncertain)
        app.logger.warning(
            "event=image_batch_result operation=%s result=%s batched=%s index=%d "
            "batch_size=%s error_code=%s certain=%s correlation_id=%s",
            operation_name,
            "failed" if operation_started else "rejected",
            str(batch_id is not None).lower(),
            index,
            batch_size if batch_size is not None else "-",
            error_code,
            str(certain).lower(),
            correlation_id,
        )
        raise
    finally:
        terminal = "single"
        if completed and batch_id is not None:
            with app.extensions["batch_lock"]:
                state = app.extensions["batch_states"].get(batch_id)
                if state is not None and not state["cancelled"]:
                    state["next_index"] += 1
                    state["next_allowed_at"] = (
                        app.config["MONOTONIC_CLOCK"]()
                        + app.config["IMAGE_INTERVAL_SECONDS"]
                    )
                    if batch_size is not None and index == batch_size - 1:
                        state["terminal"] = "completed"
                    state["updated_at"] = app.config["MONOTONIC_CLOCK"]()
                    terminal = state["terminal"] or "continuing"
                elif state is not None and state["cancelled"]:
                    terminal = "cancelled"
        if completed:
            app.logger.info(
                "event=image_batch_result operation=%s result=success batched=%s index=%d "
                "batch_size=%s terminal=%s correlation_id=%s",
                operation_name,
                str(batch_id is not None).lower(),
                index,
                batch_size if batch_size is not None else "-",
                terminal,
                correlation_id,
            )
        operation_lock.release()


def _image_result(
    image: dict[str, str],
    *,
    seed: int | None,
    index: int,
) -> dict[str, Any]:
    """将官方单图响应收敛为前端统一的 images 数组成员。"""

    return {
        "data": image["data"],
        "mime_type": image["mime_type"],
        "seed": seed,
        "index": index,
    }



def _save_generated_images(images: list[dict], parameters: dict, *, version_parameters=None, version_context=None,
                           version_editor=None) -> None:
    """将成功结果保存到本机；写盘失败时仍返回图片，避免重复消耗生成额度。"""
    for image in images:
        try:
            settings = current_app.extensions["local_store"].read("settings")
            metadata = dict(parameters)
            metadata["seed"] = image["seed"]
            prefix = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(settings.get("fileNamePrefix") or "AI_Image"))[:80]
            method = settings.get("namingMethod", "seed")
            if method == "prompt32":
                label = str(metadata.get("prompt") or metadata.get("positivePrompt") or "image").strip()[:32]
            elif method == "random":
                label = "".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(8))
            elif method in {"datetime", "localDateTime"}:
                label = datetime.now().strftime("%Y-%m-%d_%H-%M-%S")
            elif method == "seed" and image.get("seed") is not None:
                label = str(image["seed"])
            else:
                label = str(int(time.time() * 1000))
            name = f"{prefix}_{label}"
            if method == "custom":
                now = datetime.now()
                prompt = str(metadata.get("prompt") or metadata.get("positivePrompt") or "")
                template = settings.get("fileNameTemplate") or "{prefix}_{seed}_{date}"
                def token(match):
                    key, limit = match.groups()
                    size = min(int(limit or 0), 120)
                    if key == "prompt":
                        return prompt.strip()[:size or 32]
                    if key == "random":
                        return "".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(size or 8))
                    return {"prefix": prefix, "seed": str(image.get("seed", label)), "date": now.strftime("%Y-%m-%d"),
                            "time": now.strftime("%H-%M-%S"), "timestamp": str(int(now.timestamp() * 1000))}.get(key, match[0])
                name = re.sub(r"\{(\w+)(?::(\d{1,3}))?\}", token, template) or label
            filename = re.sub(r'[<>:"/\\|?*\x00-\x1f\s]+', "_", name).strip("._-") or label
            filename = re.sub(r"_+", "_", filename)
            saved = current_app.extensions["image_library"].save_generated(
                base64.b64decode(image["data"]), filename=filename, metadata=metadata,
            )
            image["saved_file"] = {"id": saved["id"], "filename": saved["filename"], "url": saved["url"]}
            image.update(width=saved["width"], height=saved["height"])
        except (OSError, ValueError, LocalStoreError, ExposableError, sqlite3.Error):
            current_app.logger.warning("event=generated_image_save_failed correlation_id=%s", _request_correlation_id())
            image["save_error"] = "LOCAL_IMAGE_SAVE_FAILED"
            if version_context:
                image["version_error"] = "LOCAL_VERSION_SAVE_FAILED"
            continue
        # 只有用户明确创建或继续作品，才把本次生成写入该作品的历史。
        if version_context:
            try:
                versions = current_app.extensions["image_library"].versions
                # 实际成图参数覆盖随机种子与尺寸；图生图、遮罩和参考输入来自工作台请求。
                snapshot = {**version_parameters, **saved["parameters"], "seed": image["seed"]}
                if version_editor is not None:
                    # 官方请求只含启用输入；本机版本另存名字、禁用条目、原图与 Vibe 编码。
                    snapshot["editor_state"] = version_editor
                    character_tabs = version_editor["parameterState"].get("characterTabs")
                    if character_tabs is not None:
                        snapshot["characterTabs"] = character_tabs
                if version_parameters.get("req_type") in {"emotion", "colorize"}:
                    # Director 的 prompt 是工具指令，不能与工作台正向提示词互相覆盖。
                    snapshot["positivePrompt"] = version_parameters.get("positivePrompt", "")
                body = {"image_ids": [saved["id"]], "parameters": snapshot,
                        "operation": "generate", "message": "生成图片"}
                body["parent_id"] = version_context["parent_version_id"]
                committed = versions.create_version(version_context["work_id"], body)
                image["version"] = {"work_id": committed["work"]["id"], "work_title": committed["work"]["title"],
                                    "version_id": committed["version"]["id"], "number": committed["version"]["number"]}
            except (OSError, ValueError, LocalStoreError, ExposableError, sqlite3.Error):
                # 上游已经成功收费，历史保存失败只能提示补存，不能把整次生成变为失败。
                current_app.logger.warning("event=generated_version_save_failed correlation_id=%s", _request_correlation_id())
                image["version_error"] = "LOCAL_VERSION_SAVE_FAILED"

def _correlation_id() -> str:
    """生成官方图像接口要求的六位字母数字关联 ID。"""

    alphabet = string.ascii_letters + string.digits
    return "".join(secrets.choice(alphabet) for _ in range(6))


def _request_correlation_id() -> str:
    """读取当前 API 请求关联 ID；无请求上下文时生成独立 ID。"""

    if has_request_context():
        correlation_id = getattr(g, "request_correlation_id", None)
        if isinstance(correlation_id, str) and correlation_id:
            return correlation_id
    return _correlation_id()


def _controlled_api_route() -> str | None:
    """返回受 Flask 路由表控制的 API 模板，不记录用户提交的原始 URL。"""

    if not request.path.startswith("/api"):
        return None
    route = request.url_rule.rule if request.url_rule is not None else None
    if isinstance(route, str) and route.startswith("/api"):
        return route
    return "/api/<unmatched>"


def _request_auth_log_fields(app: Flask) -> tuple[bool, str]:
    """读取请求对应的认证状态，不返回或记录 opaque Session ID。"""

    authenticated = getattr(g, "request_authenticated", None)
    login_mode = getattr(g, "request_login_mode", None)
    if isinstance(authenticated, bool):
        safe_login_mode = (
            login_mode if login_mode in {"persistent_token", "password"} else "none"
        )
        return authenticated, safe_login_mode

    session_id = request.cookies.get(app.config["SESSION_COOKIE_NAME"])
    if not session_id:
        return False, "none"
    with app.extensions["session_lock"]:
        entry = app.extensions["local_sessions"].get(session_id)
        if entry is None:
            return False, "none"
        mode = entry.get("login_mode")
        return bool(entry["token"]), mode if mode in {"persistent_token", "password"} else "none"


def _log_local_json(operation: str, collection: str, value: Any) -> None:
    """记录本地 JSON 操作类型和条目数，绝不记录实际内容。"""

    item_count = len(value) if isinstance(value, (dict, list)) else 0
    current_app.logger.info(
        "event=local_json operation=%s collection=%s item_count=%d correlation_id=%s",
        operation,
        collection,
        item_count,
        _request_correlation_id(),
    )


def _account_change_correlation_id() -> str:
    """生成账户恢复日志允许保存的六位关联 ID。"""

    alphabet = string.ascii_letters + string.digits
    return "".join(secrets.choice(alphabet) for _ in range(6))


def _prepare_note(note: Any, inherited_id: str | None = None) -> dict[str, Any]:
    """复制并校验一条笔记，必要时继承或生成本地 opaque ID。"""

    if not isinstance(note, dict):
        raise ApiError("note must be a JSON object.")
    prepared = copy.deepcopy(note)
    title = prepared.get("title")
    if not isinstance(title, str) or not title.strip():
        raise ApiError("note.title must be a non-empty string.")
    note_id = prepared.get("id", inherited_id)
    if note_id is None:
        note_id = uuid.uuid4().hex
    if not isinstance(note_id, str) or not note_id.strip() or len(note_id) > 128:
        raise ApiError("note.id must be a non-empty string of at most 128 characters.")
    prepared["id"] = note_id
    return prepared


def _ensure_no_account_recovery() -> None:
    """存在恢复日志时阻断普通登录、图像 mutation 和新账户变更。"""

    if current_app.extensions["account_recovery_journal"].load() is not None:
        raise ApiError(
            "An unfinished account change must be resolved before continuing.",
            409,
            "ACCOUNT_RECOVERY_REQUIRED",
            {"recovery_required": True},
        )


def create_app(
    test_config: dict[str, Any] | None = None,
    novelai_client: NovelAIClient | None = None,
) -> Flask:
    """
    创建默认仅本机访问、可显式开启局域网访问的 Flask 应用。

    Args:
        test_config: 测试或嵌入运行时覆盖的非敏感配置。
        novelai_client: 测试时可注入的官方客户端。

    Returns:
        已注册本地会话、NovelAI 与 JSON 存储路由的 Flask 应用。
    """

    file_config = {} if test_config is not None else load_local_config()
    app = Flask(__name__, static_folder=None)
    app.config.update(
        HOST="127.0.0.1",
        ALLOW_LAN=False,
        PORT=5000,
        DATA_DIR=str(BASE_DIR / "data"),
        FRONTEND_OUT_DIR=str(BASE_DIR.parent / "next_nai_web" / "out"),
        SESSION_COOKIE_NAME="nai_local_session",
        SESSION_COOKIE_SECURE=False,
        SESSION_TTL_SECONDS=12 * 60 * 60,
        IMAGE_INTERVAL_SECONDS=15.0,
        BATCH_STATE_TTL_SECONDS=5 * 60,
        UPSTREAM_TIMEOUT_SECONDS=120.0,
        LOCAL_STORE_MAX_BYTES=10 * 1024 * 1024,
        INFERENCE_MODELS_DIR="",
        INFERENCE_DEVICE="auto",
        INFERENCE_THREADS=4,
        MAX_CONTENT_LENGTH=80 * 1024 * 1024,
        MONOTONIC_CLOCK=time.monotonic,
    )
    app.config.update({str(key).upper(): value for key, value in file_config.items()})
    if test_config:
        app.config.update(test_config)

    if not isinstance(app.config["ALLOW_LAN"], bool):
        raise ValueError("allow_lan must be a JSON boolean.")
    lan_override = os.getenv("NOVELAI_LOCAL_ALLOW_LAN")
    if lan_override not in {None, "0", "1"}:
        raise ValueError("NOVELAI_LOCAL_ALLOW_LAN must be exactly 0 or 1.")
    if lan_override is not None:
        app.config["ALLOW_LAN"] = lan_override == "1"
    if app.config["ALLOW_LAN"]:
        app.config["HOST"] = "0.0.0.0"
    elif app.config["HOST"] not in TRUSTED_HOSTS:
        raise ValueError("The local API host must be a loopback address.")
    app.config["LAN_IPV4_ADDRESSES"] = discover_lan_ipv4_addresses() if app.config["ALLOW_LAN"] else []
    app.config["ALLOWED_HOSTS"] = TRUSTED_HOSTS | set(app.config["LAN_IPV4_ADDRESSES"])
    if (
        isinstance(app.config["PORT"], bool)
        or not isinstance(app.config["PORT"], int)
        or not 1 <= app.config["PORT"] <= 65535
    ):
        raise ValueError("The local API port must be between 1 and 65535.")
    data_dir = Path(app.config["DATA_DIR"])
    if not data_dir.is_absolute():
        data_dir = BASE_DIR / data_dir
    app.config["DATA_DIR"] = str(data_dir.resolve())
    frontend_out_dir = Path(app.config["FRONTEND_OUT_DIR"])
    if not frontend_out_dir.is_absolute():
        frontend_out_dir = BASE_DIR / frontend_out_dir
    app.config["FRONTEND_OUT_DIR"] = str(frontend_out_dir.resolve())
    port = int(app.config["PORT"])
    # 开发来源保持固定；局域网来源必须在请求时与目标本机 IP 和服务端口同源。
    app.config["ALLOWED_ORIGINS"] = {
        f"http://localhost:{port}",
        f"http://127.0.0.1:{port}",
        f"http://[::1]:{port}",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://[::1]:3000",
    }

    app.extensions["novelai_client"] = novelai_client or NovelAIClient(
        app.config["UPSTREAM_TIMEOUT_SECONDS"],
        tls_bindings_path=Path(app.config["DATA_DIR"]) / "novelai-tls-bindings.json",
    )
    app.extensions["local_store"] = LocalJsonStore(
        app.config["DATA_DIR"],
        app.config["LOCAL_STORE_MAX_BYTES"],
    )
    app.extensions["comic_llm_keys"] = ComicLLMKeyStore(app.config["DATA_DIR"])
    llm_configuration = app.extensions["local_store"].read("comic-llm")
    if "providers" not in llm_configuration:
        # 只在启动时升级旧单接口配置，密钥仍按原协议和地址读取，不复制秘密文件。
        previous_settings = validate_llm_settings(llm_configuration)
        llm_configuration = {"activeProviderId": "novelai", "providers": [
            {"id": "novelai", "name": "NovelAI", "enabled": True, "settings": validate_llm_settings({})},
        ]}
        if previous_settings["provider"] != "novelai":
            llm_configuration["providers"].append({"id": "legacy", "name": previous_settings["provider"],
                "enabled": True, "settings": previous_settings})
            llm_configuration["activeProviderId"] = "legacy"
        app.extensions["local_store"].write("comic-llm", llm_configuration)
    validate_llm_configuration(llm_configuration)
    app.extensions["reference_store"] = ReferenceStore(
        app.config["DATA_DIR"],
        Path(app.config["FRONTEND_OUT_DIR"]).parent / "public",
    )
    settings = app.extensions["local_store"].read("settings")
    app.extensions["image_library"] = LocalImageLibrary(app.config["DATA_DIR"], settings.get("outputDirectory"))
    model_directory = app.config["INFERENCE_MODELS_DIR"]
    if not isinstance(model_directory, str):
        raise ValueError("inference_models_dir must be a path string.")
    model_directory = Path(model_directory) if model_directory else Path(app.config["DATA_DIR"]) / "models"
    if not model_directory.is_absolute():
        model_directory = BASE_DIR / model_directory
    app.extensions["local_inference"] = LocalInference(
        model_directory, app.extensions["image_library"],
        app.config["INFERENCE_DEVICE"], app.config["INFERENCE_THREADS"],
    )
    migrate_reference_library(app.extensions["image_library"], app.extensions["reference_store"], app.extensions["local_store"])
    app.extensions["local_sessions"] = {}
    app.extensions["session_lock"] = threading.RLock()
    app.extensions["batch_states"] = {}
    app.extensions["batch_lock"] = threading.RLock()
    app.extensions["image_operation_lock"] = threading.Lock()
    recovery_journal = RecoveryJournal(
        Path(app.config["DATA_DIR"]) / "account-change-recovery.json"
    )
    app.extensions["account_recovery_journal"] = recovery_journal
    app.extensions["account_change_coordinator"] = AccountChangeCoordinator(
        app.extensions["novelai_client"],
        recovery_journal,
    )

    @app.before_request
    def log_api_request_start() -> None:
        """记录 API 请求开始信息，不读取正文、查询值或认证材料。"""

        route = _controlled_api_route()
        if route is None:
            return
        g.request_started_at = time.perf_counter()
        g.request_correlation_id = _correlation_id()
        authenticated, login_mode = _request_auth_log_fields(app)
        g.request_authenticated = authenticated
        g.request_login_mode = login_mode
        g.request_route = route
        app.logger.info(
            "event=api_request_start method=%s route=%s authenticated=%s "
            "login_mode=%s correlation_id=%s",
            request.method,
            route,
            str(authenticated).lower(),
            login_mode,
            g.request_correlation_id,
        )

    @app.after_request
    def log_api_request_complete(response: Response) -> Response:
        """记录 API 终态、耗时和稳定错误码，不解析成功响应正文。"""

        route = getattr(g, "request_route", None)
        started_at = getattr(g, "request_started_at", None)
        if not isinstance(route, str) or not isinstance(started_at, float):
            return response
        authenticated, login_mode = _request_auth_log_fields(app)
        error_code = "-"
        certain = response.status_code < 500
        if response.status_code >= 400 and response.is_json:
            payload = response.get_json(silent=True)
            if isinstance(payload, dict):
                if isinstance(payload.get("code"), str):
                    error_code = payload["code"]
                if isinstance(payload.get("certain"), bool):
                    certain = payload["certain"]
        level = logging.ERROR if response.status_code >= 500 else (
            logging.WARNING if response.status_code >= 400 else logging.INFO
        )
        app.logger.log(
            level,
            "event=api_request_complete method=%s route=%s status=%d elapsed_ms=%.2f "
            "authenticated=%s login_mode=%s error_code=%s certain=%s correlation_id=%s",
            request.method,
            route,
            response.status_code,
            (time.perf_counter() - started_at) * 1000,
            str(authenticated).lower(),
            login_mode,
            error_code,
            str(certain).lower(),
            _request_correlation_id(),
        )
        return response

    @app.before_request
    def enforce_local_request_boundary() -> Response | None:
        """只接收回环或已枚举的本机 LAN Host，并校验实际连接地址与浏览器来源。"""

        g.allowed_request_origins = set()
        try:
            parsed_host = urlsplit(f"http://{request.host}")
            hostname = parsed_host.hostname
            host_port = parsed_host.port if parsed_host.port is not None else (443 if request.scheme == "https" else 80)
        except ValueError:
            hostname = None
        if hostname not in app.config["ALLOWED_HOSTS"]:
            raise ApiError("The Host header is not allowed.", 400, "HOST_NOT_ALLOWED")
        is_lan_host = hostname in app.config["LAN_IPV4_ADDRESSES"]
        if (parsed_host.username is not None or parsed_host.password is not None or parsed_host.path or parsed_host.query
                or parsed_host.fragment or (is_lan_host and host_port != app.config["PORT"])):
            raise ApiError("The Host header is not allowed.", 400, "HOST_NOT_ALLOWED")

        # 使用 WSGI 的真实 peer，不读取 Forwarded/X-Forwarded-For 提供的地址。
        try:
            peer = ipaddress.ip_address(request.remote_addr or "")
        except ValueError:
            peer = None
        if isinstance(peer, ipaddress.IPv6Address) and peer.ipv4_mapped is not None:
            peer = peer.ipv4_mapped
        is_lan_peer = isinstance(peer, ipaddress.IPv4Address) and any(peer in network for network in LAN_IPV4_NETWORKS)
        if peer is None or not (peer.is_loopback or (app.config["ALLOW_LAN"] and is_lan_peer)):
            raise ApiError("Only local or enabled private-network connections are allowed.", 403, "PEER_NOT_ALLOWED")

        allowed_origins = set() if is_lan_host else set(app.config["ALLOWED_ORIGINS"])
        if is_lan_host:
            allowed_origins.add(f"{request.scheme}://{hostname}:{app.config['PORT']}")
            if app.config["PORT"] == (443 if request.scheme == "https" else 80):
                allowed_origins.add(f"{request.scheme}://{hostname}")
        g.allowed_request_origins = allowed_origins

        origin = request.headers.get("Origin")
        if origin and not _origin_is_allowed(origin, allowed_origins):
            raise ApiError("The Origin header is not allowed.", 403, "ORIGIN_NOT_ALLOWED")
        if request.method in MUTATING_METHODS and request.method != "OPTIONS" and not origin:
            raise ApiError("The Origin header is required.", 403, "ORIGIN_REQUIRED")
        if request.method == "OPTIONS":
            return Response(status=204)
        return None

    @app.after_request
    def add_local_cors_headers(response: Response) -> Response:
        """仅为批准的本地前端 Origin 返回凭据型 CORS 头。"""

        origin = request.headers.get("Origin")
        if origin and _origin_is_allowed(origin, getattr(g, "allowed_request_origins", set())):
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Access-Control-Allow-Credentials"] = "true"
            response.headers["Access-Control-Allow-Headers"] = "Content-Type, X-CSRF-Token"
            response.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS"
            response.headers.add("Vary", "Origin")
        response.headers.setdefault("Cache-Control", "no-store")
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        return response

    @app.errorhandler(ApiError)
    def handle_api_error(error: ApiError) -> tuple[Response, int]:
        """返回本地业务错误。"""

        return _error_response(error)

    @app.errorhandler(ComicPlanError)
    @app.errorhandler(ExposableError)
    def handle_payload_error(error: ExposableError) -> tuple[Response, int]:
        """返回已由原 payload builder 清理过的校验错误。"""

        return _error_response(ApiError(error.message, error.status_code, error.code or "INVALID_REQUEST"))

    @app.errorhandler(NovelAIUpstreamError)
    def handle_upstream_error(error: NovelAIUpstreamError) -> tuple[Response, int] | Response:
        """返回上游错误，并在官方 401 时同步清除本地会话。"""

        response, status_code = _error_response(error)
        if error.status_code == 401:
            _delete_session(request.cookies.get(app.config["SESSION_COOKIE_NAME"]))
            _expire_session_cookie(response)
        return response, status_code

    @app.errorhandler(NotebookValidationError)
    def handle_notebook_validation(error: NotebookValidationError) -> tuple[Response, int]:
        """向界面返回可修正的分组或导入错误。"""
        return _error_response(ApiError(str(error), 400, "NOTE_GROUP_INVALID"))

    @app.errorhandler(LocalStoreError)
    def handle_local_store_error(error: LocalStoreError) -> tuple[Response, int]:
        """隐藏本地文件路径并返回稳定存储错误。"""

        return _error_response(ApiError("Local data could not be saved or read.", 500, "LOCAL_STORE_ERROR"))

    @app.errorhandler(CredentialChangeRejected)
    def handle_account_change_rejected(error: CredentialChangeRejected) -> tuple[Response, int]:
        """返回官方明确拒绝的账户变更。"""

        return _error_response(ApiError(
            "NovelAI rejected the account change.",
            400,
            "ACCOUNT_CHANGE_REJECTED",
        ))

    @app.errorhandler(CredentialChangeUncertain)
    def handle_account_change_uncertain(error: CredentialChangeUncertain) -> tuple[Response, int]:
        """提示调用方必须进入恢复流程，绝不猜测 mutation 结果。"""

        return _error_response(ApiError(
            "The account change result is uncertain. Use the recovery flow before continuing.",
            409,
            "ACCOUNT_CHANGE_UNCERTAIN",
            {"recovery_required": True},
            uncertain=True,
        ))

    @app.errorhandler(CredentialChangeError)
    def handle_account_change_error(error: CredentialChangeError) -> tuple[Response, int]:
        """隐藏凭据与恢复摘要并返回稳定账户错误。"""

        recovery_required = app.extensions["account_recovery_journal"].load() is not None
        return _error_response(ApiError(
            "The account change could not be completed safely.",
            409 if recovery_required else 400,
            "ACCOUNT_CHANGE_FAILED",
            {"recovery_required": recovery_required},
            uncertain=recovery_required,
        ))

    @app.errorhandler(RequestEntityTooLarge)
    def handle_large_request(error: RequestEntityTooLarge) -> tuple[Response, int]:
        """拒绝超过本地 API 明确上限的请求正文。"""

        return _error_response(ApiError("The request body is too large.", 413, "REQUEST_TOO_LARGE"))

    @app.errorhandler(Exception)
    def handle_unexpected_error(error: Exception) -> tuple[Response, int]:
        """把未预期异常收敛为安全 JSON，同时保留测试传播行为。"""

        if app.config.get("PROPAGATE_EXCEPTIONS"):
            raise error
        correlation_id = _request_correlation_id()
        app.logger.error(
            "event=unhandled_api_error error_type=%s traceback=%s "
            "certain=false correlation_id=%s",
            type(error).__name__,
            _safe_traceback_frames(error),
            correlation_id,
        )
        return jsonify({
            "success": False,
            "error": "The local service encountered an unexpected error.",
            "code": "INTERNAL_ERROR",
            "certain": False,
            "uncertain": True,
            "correlation_id": correlation_id,
        }), 500

    @app.post("/api/session")
    @app.get("/api/session")
    def get_session() -> Response:
        """读取会话；打开工作区时为新浏览器分配独立 Cookie 和 CSRF。"""
        session_id, entry = _current_session()
        new_session = entry is None
        if new_session:
            if request.method == "GET":
                return jsonify({"authenticated": False})
            session_id, entry = _create_session("", {}, login_mode="guest")
        response = jsonify({
            "authenticated": bool(entry["token"]),
            "csrf_token": entry["csrf_token"],
            "account_snapshot": entry["account_snapshot"] if entry["token"] else None,
        })
        if new_session:
            _set_session_cookie(response, session_id)
        return response

    @app.post("/api/session/persistent-token")
    def login_persistent_token() -> Response:
        """验证 PAT 并建立只存在于内存中的本地会话。"""

        _ensure_no_account_recovery()
        payload = _request_json()
        token = payload.get("token")
        if not isinstance(token, str) or not token.strip() or len(token) > 4096:
            raise ApiError("A valid persistent token is required.", 400, "TOKEN_INVALID")
        token = token.strip()
        raw_snapshot = app.extensions["novelai_client"].account_snapshot(token)
        account_snapshot = _build_account_snapshot(raw_snapshot, "persistent_token")
        old_session_id = request.cookies.get(app.config["SESSION_COOKIE_NAME"])
        _delete_session(old_session_id)
        session_id, entry = _create_session(
            token,
            account_snapshot,
            login_mode="persistent_token",
        )
        g.request_authenticated = True
        g.request_login_mode = "persistent_token"
        app.logger.info(
            "event=session_login result=success login_mode=persistent_token correlation_id=%s",
            _request_correlation_id(),
        )
        response = jsonify({
            "authenticated": True,
            "csrf_token": entry["csrf_token"],
            "account_snapshot": entry["account_snapshot"],
        })
        _set_session_cookie(response, session_id)
        return response

    @app.post("/api/session/password")
    def login_password() -> Response:
        """本机派生登录密钥，官方登录成功后立即丢弃原始密码。"""

        _ensure_no_account_recovery()
        payload = _request_json()
        email = payload.get("email")
        password = payload.get("password")
        if not isinstance(email, str) or not email.strip() or len(email) > 320:
            raise ApiError("A valid email address is required.", 400, "EMAIL_INVALID")
        if not isinstance(password, str) or not password or len(password) > 4096:
            raise ApiError("A valid password is required.", 400, "PASSWORD_INVALID")
        try:
            token = app.extensions["novelai_client"].login_with_password(email.strip(), password)
        finally:
            password = None
            payload.pop("password", None)
        normalized_email = email.strip().lower()
        raw_snapshot = app.extensions["novelai_client"].account_snapshot(token)
        account_snapshot = _build_account_snapshot(raw_snapshot, "password", normalized_email)
        old_session_id = request.cookies.get(app.config["SESSION_COOKIE_NAME"])
        _delete_session(old_session_id)
        session_id, entry = _create_session(
            token,
            account_snapshot,
            login_mode="password",
            account_email=normalized_email,
        )
        g.request_authenticated = True
        g.request_login_mode = "password"
        app.logger.info(
            "event=session_login result=success login_mode=password correlation_id=%s",
            _request_correlation_id(),
        )
        response = jsonify({
            "authenticated": True,
            "csrf_token": entry["csrf_token"],
            "account_snapshot": entry["account_snapshot"],
        })
        _set_session_cookie(response, session_id)
        return response

    @app.delete("/api/session")
    @session_required(csrf=True)
    def logout() -> Response:
        """清除当前进程中的令牌、CSRF 与批次状态。"""

        _delete_session(g.local_session_id)
        app.logger.info(
            "event=session_logout result=success login_mode=%s correlation_id=%s",
            g.local_session["login_mode"],
            _request_correlation_id(),
        )
        response = jsonify({"authenticated": False})
        _expire_session_cookie(response)
        return response

    @app.get("/api/account")
    @session_required()
    def get_account() -> Response:
        """刷新并返回官方账户信息与订阅聚合快照。"""

        snapshot = _refresh_account_snapshot(g.local_session)
        return jsonify({"account_snapshot": snapshot})

    def _perform_account_change(operation: str) -> Response:
        """在全局 operation lock 内执行一次密码或邮箱变更。"""

        _ensure_no_account_recovery()
        if g.local_session["login_mode"] != "password":
            raise ApiError(
                "Credential management requires an email and password login.",
                403,
                "CREDENTIAL_MANAGEMENT_REQUIRES_PASSWORD_LOGIN",
            )
        payload = _request_json()
        if payload.get("backup_confirmed") is not True:
            raise ApiError(
                "You must confirm that your recovery backup is current.",
                400,
                "BACKUP_CONFIRMATION_REQUIRED",
            )
        current_password = payload.get("current_password")
        if not isinstance(current_password, str) or not current_password:
            raise ApiError("The current password is required.", 400, "CURRENT_PASSWORD_REQUIRED")
        if len(current_password) > 4096:
            raise ApiError("The current password is too long.", 400, "CURRENT_PASSWORD_INVALID")
        source_email = g.local_session.get("account_email")
        if not isinstance(source_email, str) or not source_email:
            raise ApiError("The current account email is unavailable.", 409, "ACCOUNT_EMAIL_UNAVAILABLE")

        if operation == "password":
            target_email = source_email
            target_password = payload.get("new_password")
            if not isinstance(target_password, str) or not target_password:
                raise ApiError("A new password is required.", 400, "NEW_PASSWORD_REQUIRED")
            if not 8 <= len(target_password) <= 4096:
                raise ApiError(
                    "The new password must contain between 8 and 4096 characters.",
                    400,
                    "NEW_PASSWORD_INVALID",
                )
        else:
            target_email = payload.get("new_email")
            target_password = current_password
            if not isinstance(target_email, str) or not target_email:
                raise ApiError("A new email address is required.", 400, "NEW_EMAIL_REQUIRED")

        with app.extensions["batch_lock"]:
            _prune_batch_states_locked(app)
            active_batch = any(
                not state["cancelled"]
                and state["terminal"] is None
                for state in app.extensions["batch_states"].values()
            )
        if active_batch:
            raise ApiError(
                "Wait for the current image batch to finish or cancel it before changing credentials.",
                409,
                "IMAGE_BATCH_ACTIVE",
            )

        correlation_id = _account_change_correlation_id()
        operation_lock = app.extensions["image_operation_lock"]
        if not operation_lock.acquire(blocking=False):
            raise ApiError(
                "Another image or account operation is still running.",
                409,
                "IMAGE_OPERATION_BUSY",
            )
        app.logger.info(
            "event=account_change_start operation=%s correlation_id=%s",
            operation,
            correlation_id,
        )
        try:
            _ensure_no_account_recovery()
            new_token = app.extensions["account_change_coordinator"].change(
                operation=operation,
                source_email=source_email,
                source_password=current_password,
                target_email=target_email,
                target_password=target_password,
                correlation_id=correlation_id,
            )
            normalized_target_email = target_email.lower()
            # 必须先切换内存身份，再清理 verified 恢复日志。
            g.local_session["token"] = new_token
            g.local_session["login_mode"] = "password"
            g.local_session["account_email"] = normalized_target_email
            g.local_session["last_snapshot"]["auth"] = {
                "login_mode": "password",
                "can_manage_credentials": True,
            }
            g.local_session["last_snapshot"]["information"]["email"] = normalized_target_email
            if operation == "email":
                # 刷新失败时不能沿用旧邮箱的已验证状态冒充新邮箱已验证。
                g.local_session["last_snapshot"]["information"]["email_verified"] = None
            snapshot = _refresh_account_snapshot(g.local_session)
            app.extensions["account_change_coordinator"].finalize()
            app.logger.info(
                "event=account_change_result operation=%s result=success correlation_id=%s",
                operation,
                correlation_id,
            )
        finally:
            current_password = None
            target_password = None
            payload.pop("current_password", None)
            payload.pop("new_password", None)
            operation_lock.release()
        return jsonify({
            "changed": True,
            "operation": operation,
            "account_snapshot": snapshot,
            "correlation_id": correlation_id,
        })

    @app.post("/api/account/change-password")
    @session_required(csrf=True)
    def change_account_password() -> Response:
        """在备份确认后同步修改官方密码并重包 keystore。"""

        return _perform_account_change("password")

    @app.post("/api/account/change-email")
    @session_required(csrf=True)
    def change_account_email() -> Response:
        """在备份确认后同步修改官方邮箱并重包 keystore。"""

        return _perform_account_change("email")

    @app.get("/api/account/recovery")
    def get_account_recovery() -> Response:
        """公开恢复是否激活及安全阶段信息，不返回任何摘要或凭据绑定。"""

        record = app.extensions["account_recovery_journal"].load()
        if record is None:
            return jsonify({"active": False})
        return jsonify({
            "active": True,
            "operation": record["operation"],
            "stage": record["stage"],
            "created_at": record["created_at"],
            "updated_at": record["updated_at"],
            "correlation_id": record["correlation_id"],
        })

    @app.post("/api/account/recovery/resolve")
    def resolve_account_recovery() -> Response:
        """用用户重新输入的旧、新凭据收敛一次中断账户变更。"""

        payload = _request_json()
        required = ("source_email", "source_password", "target_email", "target_password")
        if any(not isinstance(payload.get(name), str) or not payload[name] for name in required):
            raise ApiError("All source and target credentials are required.")
        if any(len(payload[name]) > 4096 for name in ("source_password", "target_password")):
            raise ApiError(
                "Recovery passwords must not exceed 4096 characters.",
                400,
                "RECOVERY_CREDENTIALS_INVALID",
            )
        operation_lock = app.extensions["image_operation_lock"]
        if not operation_lock.acquire(blocking=False):
            raise ApiError(
                "Another image or account operation is still running.",
                409,
                "IMAGE_OPERATION_BUSY",
            )
        try:
            status, new_token = app.extensions["account_change_coordinator"].resolve(
                source_email=payload["source_email"],
                source_password=payload["source_password"],
                target_email=payload["target_email"],
                target_password=payload["target_password"],
            )
            if status != "completed" or not new_token:
                raise CredentialChangeError("恢复流程没有确认目标凭据")
            target_email = payload["target_email"].lower()
            session_id, entry = _current_session()
            created_session = entry is None or not entry["token"]
            if created_session:
                _delete_session(session_id)
                raw_snapshot = app.extensions["novelai_client"].account_snapshot(new_token)
                snapshot = _build_account_snapshot(raw_snapshot, "password", target_email)
                session_id, entry = _create_session(
                    new_token,
                    snapshot,
                    login_mode="password",
                    account_email=target_email,
                )
            else:
                entry["token"] = new_token
                entry["login_mode"] = "password"
                entry["account_email"] = target_email
                entry["last_snapshot"]["auth"] = {
                    "login_mode": "password",
                    "can_manage_credentials": True,
                }
                entry["last_snapshot"]["information"]["email"] = target_email
                if payload["source_email"].lower() != target_email:
                    # 改邮恢复同样只能由新邮箱的官方 information 恢复验证状态。
                    entry["last_snapshot"]["information"]["email_verified"] = None
                snapshot = _refresh_account_snapshot(entry)
            app.extensions["account_change_coordinator"].finalize()
        finally:
            for name in required:
                if name.endswith("password"):
                    payload.pop(name, None)
            operation_lock.release()

        response = jsonify({
            "status": "completed",
            "authenticated": True,
            "csrf_token": entry["csrf_token"],
            "account_snapshot": snapshot,
        })
        if created_session:
            _set_session_cookie(response, session_id)
        return response

    def comic_llm_response(configuration: dict[str, Any]) -> Response:
        """返回 Provider 清单与密钥状态，不返回密钥正文。

        Args:
            configuration: 已保存的不含密钥的配置。

        Returns:
            前端设置面板和当前编排模型需要的 JSON 响应。
        """
        credentials = g.local_session.get("llm_credentials", {})
        providers = []
        for provider in configuration["providers"]:
            identity = llm_key_identity(provider)
            saved_key = app.extensions["comic_llm_keys"].get(*identity)
            providers.append({**provider, "hasApiKey": bool(saved_key or credentials.get(identity)), "rememberApiKey": bool(saved_key)})
        selected = select_llm_provider({**configuration, "providers": providers})
        return jsonify({"configuration": {**configuration, "providers": providers}, "settings": selected["settings"],
                        "hasApiKey": selected["hasApiKey"], "rememberApiKey": selected["rememberApiKey"]})

    @app.get("/api/comic/llm-settings")
    @session_required(allow_guest=True)
    def get_comic_llm_settings() -> Response:
        """读取 Provider 配置和密钥状态。"""
        return comic_llm_response(app.extensions["local_store"].read("comic-llm"))

    @app.put("/api/comic/llm-settings")
    @session_required(csrf=True, allow_guest=True)
    def comic_llm_settings() -> Response:
        """保存接口设置，按用户选择把密钥留在会话或记住到本机。"""
        payload = _request_json()
        store = app.extensions["local_store"]
        previous = store.read("comic-llm")
        if "configuration" in payload:
            configuration = validate_llm_configuration(payload["configuration"])
            key_changes = payload.get("credentials", {})
        else:
            # 旧页面尚未刷新时仍能保存；升级后的 UI 使用具名配置。
            settings = validate_llm_settings(payload.get("settings"))
            provider_id = "novelai" if settings["provider"] == "novelai" else "legacy"
            providers = [item for item in previous["providers"] if item["id"] != provider_id]
            providers.append({"id": provider_id, "name": "NovelAI" if provider_id == "novelai" else settings["provider"],
                              "enabled": True, "settings": settings})
            configuration = validate_llm_configuration({"providers": providers, "activeProviderId": provider_id})
            key_changes = {provider_id: payload}
        if not isinstance(key_changes, dict) or any(not isinstance(value, dict) for value in key_changes.values()):
            raise ApiError("密钥设置无效。")
        credentials = g.local_session.setdefault("llm_credentials", {})
        key_store = app.extensions["comic_llm_keys"]
        disk_changes, session_changes = {}, {}
        for provider in configuration["providers"]:
            change = key_changes.get(provider["id"], {})
            api_key = change.get("apiKey", "")
            if not isinstance(api_key, str) or any(char in api_key for char in ("\r", "\n")):
                raise ApiError("API Key must be a single line of text.")
            identity = llm_key_identity(provider)
            saved_key = key_store.get(*identity)
            remember = change.get("rememberApiKey", bool(saved_key))
            if not isinstance(remember, bool):
                raise ApiError("Remember API Key must be true or false.")
            key = api_key.strip() or saved_key or credentials.get(identity, "")
            if change.get("clearApiKey") is True:
                key, remember = "", False
            disk_changes[identity] = key if remember else ""
            session_changes[identity] = "" if remember else key
        current_ids = {item["id"] for item in configuration["providers"]}
        removed_scopes = tuple(scope for item in previous["providers"] if item["id"] not in current_ids
            for scope in (tuple(PROVIDER_URLS) if item["id"] == "legacy" else tuple(f"{item['id']}:{protocol}" for protocol in PROVIDER_URLS)))
        store.write("comic-llm", configuration)
        key_store.update(disk_changes, removed_scopes)
        for identity in list(credentials):
            if identity[0] in removed_scopes:
                credentials.pop(identity)
        for identity, key in session_changes.items():
            if key:
                credentials[identity] = key
            else:
                credentials.pop(identity, None)
        return comic_llm_response(configuration)

    @app.post("/api/comic/llm-test")
    @session_required(csrf=True, allow_guest=True)
    def test_comic_llm() -> Response:
        """用已保存接口发送一条小型 JSON 请求，确认密钥、模型与结构化输出可用。"""
        provider = select_llm_provider(app.extensions["local_store"].read("comic-llm"), _request_json().get("providerId"))
        settings = provider["settings"]
        if settings["provider"] == "novelai":
            raise ApiError("Select a custom AI API before testing it.")
        identity = llm_key_identity(provider)
        api_key = app.extensions["comic_llm_keys"].get(*identity) or g.local_session.get("llm_credentials", {}).get(identity, "")
        text = complete_custom_llm(settings, api_key, {
            "model": settings["formatModel"] or settings["model"],
            "messages": [{"role": "user", "content": 'Return this JSON object: {"ok": true}'}],
        }, {"type": "object", "properties": {"ok": {"type": "boolean"}}, "required": ["ok"], "additionalProperties": False})
        try:
            fenced = re.fullmatch(r"\s*```(?:json)?\s*\n(.*?)\n```\s*", text, flags=re.DOTALL | re.IGNORECASE)
            valid = json.loads(fenced[1] if fenced else text) == {"ok": True}
        except ValueError:
            valid = False
        if not valid:
            raise ApiError("The model responded but did not return the requested JSON object.", 502, "LLM_INVALID_JSON")
        return jsonify({"success": True})

    @app.post("/api/comic/complete")
    @session_required(csrf=True, allow_guest=True)
    def complete_comic_stage() -> Response:
        """用当前账号已选的模型执行漫画项目的一个编排步骤，返回可编辑的 JSON 结果。"""
        body = _request_json()
        stage = body.get("modelField")
        if stage not in ("storyModel", "extractModel", "formatModel") or not isinstance(body.get("system"), str) or not isinstance(body.get("schema"), dict):
            raise ApiError("Invalid comic planning step.")
        provider = select_llm_provider(app.extensions["local_store"].read("comic-llm"), body.get("providerId"))
        settings = provider["settings"]
        if settings["provider"] == "novelai":
            if not g.local_session["token"]:
                raise ApiError("Sign in to NovelAI to generate.", 401, "AUTH_REQUIRED")
            _ensure_no_account_recovery()
        model = settings[stage] or settings["model"]
        system = body["system"] + "\nJSON Schema: " + json.dumps(body["schema"], ensure_ascii=False)
        messages = [{"role": "system", "content": system}, {"role": "user", "content": json.dumps(body.get("input"), ensure_ascii=False)}]
        if settings["provider"] == "novelai":
            subscription = g.local_session["account_snapshot"]["subscription"]
            opus = subscription["active"] and subscription["tier"] >= 3
            model = model or ("xialong-v1" if stage == "storyModel" and opus else "glm-4-6")
            if model not in ("glm-4-6", "xialong-v1") or (model == "xialong-v1" and not opus):
                raise ApiError("The story model is unavailable for this subscription.")
            text = app.extensions["novelai_client"].chat_completion(g.local_session["token"], {
                "model": model, "messages": messages, "stream": True, "enable_thinking": False, "max_tokens": 4096,
            }, _request_correlation_id())
        else:
            identity = llm_key_identity(provider)
            key = app.extensions["comic_llm_keys"].get(*identity) or g.local_session.get("llm_credentials", {}).get(identity, "")
            text = complete_custom_llm(settings, key, {"model": model, "messages": messages}, body["schema"])
        fenced = re.fullmatch(r"\s*```(?:json)?\s*\n(.*?)\n```\s*", text, flags=re.DOTALL | re.IGNORECASE)
        try:
            result = json.loads(fenced[1] if fenced else text)
        except ValueError as exc:
            raise ApiError("The model did not return complete JSON.", 502, "COMIC_PLAN_INVALID_JSON") from exc
        return jsonify({"result": result})

    @app.post("/api/comic/plan")
    @session_required(csrf=True, allow_guest=True)
    def create_comic_plan() -> Response:
        """用 NovelAI 或已配置的自定义接口编排漫画，返回完整计划后才允许前端生图。

        Args:
            None. 剧情、参考分镜和编排设置由 JSON 请求体提供。

        Returns:
            可编辑的漫画计划及本次请求编号，不包含账号凭据。
        """
        correlation_id = _request_correlation_id()
        provider = select_llm_provider(app.extensions["local_store"].read("comic-llm"))
        settings = provider["settings"]
        if settings["provider"] == "novelai":
            if not g.local_session["token"]:
                raise ApiError("Sign in to NovelAI to generate.", 401, "AUTH_REQUIRED")
            _ensure_no_account_recovery()
        identity = llm_key_identity(provider)
        api_key = app.extensions["comic_llm_keys"].get(*identity) or g.local_session.get("llm_credentials", {}).get(identity, "")
        plan = plan_comic(
            app.extensions["novelai_client"], g.local_session["token"],
            g.local_session["account_snapshot"].get("subscription", {}), _request_json(),
            correlation_id=correlation_id,
            llm_settings=settings if settings["provider"] != "novelai" else None,
            llm_api_key=api_key,
        )
        return jsonify({"plan": plan, "correlation_id": correlation_id})

    @app.post("/api/images/generate")
    @session_required(csrf=True)
    def generate_image() -> Response:
        """使用原 ImageGenerationService 参数同步生成一张 NovelAI 图像。"""

        _ensure_no_account_recovery()
        source_payload = copy.deepcopy(_request_json())
        comic_project_id = source_payload.pop("comicProjectId", None)
        version_context = app.extensions["image_library"].versions.validate_context(source_payload.pop("version_context", None))
        version_editor = source_payload.pop("version_editor", None)
        if not version_context:
            version_editor = None
        elif version_editor is not None:
            version_editor = validate_version_editor(version_editor)
        batch_id, index, batch_size = _parse_batch_metadata(source_payload)
        if source_payload.get("image_tool") == "enhance":
            # 增强只处理当前图片，工作区上一次任务的遮罩与参考图不参与本次请求。
            for field in (*DIRECTOR_REFERENCE_PARAM_KEYS, *VIBE_PARAM_KEYS, "mask", "req_type"):
                source_payload.pop(field, None)
        validate_generation_images(source_payload)
        model_name = source_payload.get("model", "nai-diffusion-3")
        if model_name not in ALL_MODELS:
            raise ApiError("The selected model is not allowed.", 400, "MODEL_NOT_SUPPORTED")
        if "width" not in source_payload:
            source_payload["width"] = 832 if model_name in V5_MODELS else 512
        if "height" not in source_payload:
            source_payload["height"] = 1216 if model_name in V5_MODELS else 512

        use_large_image = bool(source_payload.get("use_upscale_credits", False))
        internal_payload = build_novelai_payload(
            source_payload,
            current_user="local",
            user_total_amount=999,
            use_upscale_credits=use_large_image,
            user_upscale_credits=NOVELAI_MAX_COST_PER_IMAGE,
        )
        official_payload = internal_payload["data"]
        if isinstance(official_payload.get("parameters"), dict):
            official_payload["parameters"]["n_samples"] = 1
        correlation_id = internal_payload["headers"].get("X-Correlation-ID") or _correlation_id()
        seed = official_payload.get("parameters", {}).get("seed")

        with _image_operation(g.local_session_id, batch_id, index, batch_size):
            if official_payload.get("req_type"):
                image = app.extensions["novelai_client"].augment_image(
                    g.local_session["token"], official_payload, correlation_id
                )
                images = [_image_result(image, seed=seed, index=index)]
            else:
                image_client = app.extensions["novelai_client"]
                operation = image_client.upscale_image if internal_payload.get("image_tool") == "upscale" else image_client.generate_image
                upstream_images = operation(
                    g.local_session["token"], official_payload, correlation_id
                )
                if len(upstream_images) != 1:
                    raise NovelAIUpstreamError(
                        "NovelAI returned an unexpected image count.",
                        502,
                        "NOVELAI_INVALID_IMAGE",
                    )
                upstream_image = upstream_images[0]
                images = [_image_result(
                    upstream_image,
                    seed=upstream_image.get("seed", seed),
                    index=upstream_image.get("index", index),
                )]
        saved_parameters = {key: value for key, value in official_payload.get("parameters", {}).items() if key in {
            "width", "height", "steps", "scale", "seed", "sampler", "noise_schedule", "cfg_rescale",
            "uc", "negative_prompt", "v4_prompt", "v4_negative_prompt", "characterPrompts", "use_coords", "sm", "sm_dyn",
            "strength", "noise", "upscaled_enhance",
        }}
        saved_parameters.update(prompt=source_payload.get("positivePrompt", source_payload.get("prompt", "")), model=model_name)
        if comic_project_id:
            saved_parameters["comicProjectId"] = comic_project_id
        if internal_payload.get("image_tool"):
            saved_parameters["image_tool"] = internal_payload["image_tool"]
        _save_generated_images(images, saved_parameters, version_parameters=source_payload,
                               version_context=version_context,
                               version_editor=version_editor)
        account_snapshot = _refresh_account_snapshot(
            g.local_session,
            preserve_success_on_unauthorized=True,
        )
        return _operation_json_response({
            "images": images,
            "account_snapshot": account_snapshot,
            "correlation_id": correlation_id,
            "batch_id": batch_id,
            "index": index,
        }, g.local_session, g.local_session_id)

    @app.post("/api/image-tools/estimate")
    @session_required(csrf=True)
    def estimate_image_tool() -> Response:
        """根据原图尺寸预估官方 Anlas，不提交生成或修改余额。

        Args:
            None. 工具参数和原图尺寸由 JSON 请求体提供。

        Returns:
            输出尺寸、预计 Anlas 和最近一次官方账号快照中的可用余额。
        """

        payload = _request_json()
        estimate = estimate_novelai_image_tool(payload, payload.get("source_width"), payload.get("source_height"))
        snapshot = g.local_session["account_snapshot"]
        balance = snapshot["anlas"]["total"] if not snapshot["stale"] else None
        return jsonify({
            **estimate,
            "balance": balance,
            "affordable": balance >= estimate["cost"] if balance is not None else None,
        })

    @app.delete("/api/images/batch")
    @session_required(csrf=True)
    def cancel_image_batch() -> Response:
        """在内存中取消一个批次，后续同批次索引会被拒绝。"""

        payload = _request_json()
        batch_id = payload.get("batch_id")
        if not isinstance(batch_id, str) or not batch_id.strip() or len(batch_id) > 128:
            raise ApiError("A valid batch_id is required.")
        batch_id = batch_id.strip()
        with app.extensions["batch_lock"]:
            _prune_batch_states_locked(app)
            state = app.extensions["batch_states"].get(batch_id)
            if state is None:
                state = {
                    "owner": g.local_session_id,
                    "next_index": 0,
                    "next_allowed_at": float("-inf"),
                    "cancelled": False,
                    "terminal": None,
                    "batch_size": None,
                    "updated_at": app.config["MONOTONIC_CLOCK"](),
                }
                app.extensions["batch_states"][batch_id] = state
            if state["owner"] != g.local_session_id:
                raise ApiError(
                    "This batch_id belongs to another local session.",
                    409,
                    "BATCH_OWNER_MISMATCH",
                )
            state["cancelled"] = True
            state["updated_at"] = app.config["MONOTONIC_CLOCK"]()
        app.logger.info(
            "event=image_batch_result operation=cancel result=cancelled batched=true "
            "index=%d batch_size=%s terminal=cancelled correlation_id=%s",
            state["next_index"],
            state["batch_size"] if state["batch_size"] is not None else "-",
            _request_correlation_id(),
        )
        account_snapshot = _refresh_account_snapshot(g.local_session)
        return jsonify({
            "cancelled": True,
            "batch_id": batch_id,
            "account_snapshot": account_snapshot,
        })

    def run_direct_image_operation(operation_name: str) -> Response:
        """执行 Upscale 或 Director 的统一同步二进制响应流程。"""

        _ensure_no_account_recovery()
        payload = copy.deepcopy(_request_json())
        batch_id, index, batch_size = _parse_batch_metadata(payload)
        image_value = payload.get("image")
        if not isinstance(image_value, str) or not image_value:
            raise ApiError("A Base64 image is required.", 400, "IMAGE_REQUIRED")
        payload["image"] = validate_base64_image(image_value, "image")
        if operation_name == "augment" and payload.get("req_type") not in DIRECTOR_TOOLS:
            raise ApiError("The selected Director tool is not allowed.", 400, "DIRECTOR_TOOL_INVALID")
        if operation_name == "upscale":
            unknown_fields = set(payload) - {"image", "model", "declared_blur_sigma", "width", "height", "scale"}
            if unknown_fields:
                raise ApiError(
                    "The upscale request contains unsupported fields.",
                    400,
                    "UPSCALE_FIELD_INVALID",
                )
            if payload.get("model") not in ALL_MODELS:
                raise ApiError(
                    "The selected upscale model is not allowed.",
                    400,
                    "MODEL_NOT_SUPPORTED",
                )
            if "declared_blur_sigma" in payload and _number_or_none(
                payload["declared_blur_sigma"]
            ) is None:
                raise ApiError("declared_blur_sigma must be a finite number.")
            if payload.get("scale", 2) != 2:
                raise ApiError("Upscale only supports scale=2.", 400, "UPSCALE_FIELD_INVALID")
            with PillowImage.open(BytesIO(base64.b64decode(payload["image"]))) as source:
                width, height = source.size
            estimate_novelai_image_tool({"image_tool": "upscale"}, width, height)
            # 尺寸以图像内容为准，不信任浏览器声明的宽高。
            payload.update(model="nai-diffusion-5-curated", width=width, height=height, scale=2)

        correlation_id = _correlation_id()
        with _image_operation(g.local_session_id, batch_id, index, batch_size):
            if operation_name == "augment":
                image = app.extensions["novelai_client"].augment_image(
                    g.local_session["token"], payload, correlation_id
                )
                images = [_image_result(image, seed=None, index=index)]
            else:
                upstream_images = app.extensions["novelai_client"].upscale_image(
                    g.local_session["token"], payload, correlation_id
                )
                if len(upstream_images) != 1:
                    raise NovelAIUpstreamError(
                        "NovelAI returned an unexpected image count.",
                        502,
                        "NOVELAI_INVALID_IMAGE",
                    )
                upstream_image = upstream_images[0]
                images = [_image_result(
                    upstream_image,
                    seed=upstream_image.get("seed"),
                    index=upstream_image.get("index", index),
                )]
        _save_generated_images(images, {key: value for key, value in payload.items()
                                      if key in {"prompt", "width", "height", "req_type", "defry", "scale"}})
        account_snapshot = _refresh_account_snapshot(
            g.local_session,
            preserve_success_on_unauthorized=True,
        )
        return _operation_json_response({
            "images": images,
            "account_snapshot": account_snapshot,
            "correlation_id": correlation_id,
            "batch_id": batch_id,
            "index": index,
        }, g.local_session, g.local_session_id)

    @app.post("/api/images/augment")
    @session_required(csrf=True)
    def augment_image() -> Response:
        """同步调用官方 Director Tools 图像增强端点。"""

        return run_direct_image_operation("augment")

    @app.post("/api/images/upscale")
    @session_required(csrf=True)
    def upscale_image() -> Response:
        """同步调用官方 NovelAI Upscale 端点。"""

        return run_direct_image_operation("upscale")

    @app.post("/api/images/vibe")
    @session_required(csrf=True)
    def encode_vibe() -> Response:
        """使用当前官方账户同步编码 Vibe。"""

        _ensure_no_account_recovery()
        payload = _request_json()
        image_value = payload.get("image")
        information_extracted = payload.get("information_extracted")
        model_name = payload.get("model")
        if not isinstance(image_value, str) or not image_value:
            raise ApiError("A Base64 image is required.", 400, "IMAGE_REQUIRED")
        image_value = validate_base64_image(image_value, "image")
        if isinstance(information_extracted, bool) or not isinstance(information_extracted, (int, float)):
            raise ApiError("information_extracted must be a number.")
        if model_name not in ALL_MODELS or model_name in V5_MODEL_FAMILY:
            raise ApiError("The selected model does not support Vibe encoding.", 400, "MODEL_CAPABILITY_NOT_SUPPORTED")
        correlation_id = _correlation_id()
        operation_lock = app.extensions["image_operation_lock"]
        if not operation_lock.acquire(blocking=False):
            raise ApiError("Another image operation is still running.", 409, "IMAGE_OPERATION_BUSY")
        try:
            result = app.extensions["novelai_client"].encode_vibe(
                g.local_session["token"],
                {
                    "image": image_value,
                    "information_extracted": information_extracted,
                    "model": model_name,
                },
                correlation_id,
            )
        finally:
            operation_lock.release()
        account_snapshot = _refresh_account_snapshot(
            g.local_session,
            preserve_success_on_unauthorized=True,
        )
        return _operation_json_response({
            "encoding": result["encoding"],
            "mime_type": result["mime_type"],
            "account_snapshot": account_snapshot,
            "correlation_id": correlation_id,
        }, g.local_session, g.local_session_id)

    @app.get("/api/images/tags")
    @session_required()
    def suggest_tags() -> Response:
        """把 prompt 与可选白名单模型提交给官方标签建议端点。"""

        prompt = request.args.get("prompt", "")
        model_name = request.args.get("model")
        if not prompt or len(prompt) > 1000:
            raise ApiError("prompt must contain between 1 and 1000 characters.")
        params = {"prompt": prompt}
        if model_name is not None:
            if model_name not in ALL_MODELS:
                raise ApiError("The selected model is not allowed.", 400, "MODEL_NOT_SUPPORTED")
            params["model"] = model_name
        tag_payload = app.extensions["novelai_client"].suggest_tags(
            g.local_session["token"], params
        )
        tags = tag_payload.get("tags", tag_payload) if isinstance(tag_payload, dict) else tag_payload
        return jsonify({
            "tags": tags,
            "account_snapshot": g.local_session["account_snapshot"],
            "correlation_id": _correlation_id(),
        })

    @app.get("/api/suggest-tags")
    @session_required(allow_guest=True)
    def suggest_bilingual_tags() -> Response:
        """把官方英文联想与本地中文词库合并，最多返回 40 条候选。

        Args:
            None. prompt 与可选 model 从查询参数读取。

        Returns:
            标签列表、数量以及官方联想是否可用的状态。
        """

        prompt = normalize_tag(request.args.get("prompt", ""))
        if len(prompt) > 200:
            raise ApiError("搜索词不能超过 200 个字符。")
        if not prompt:
            return jsonify({"tags": [], "count": 0, "upstream_status": "not_requested"})
        model_name = request.args.get("model")
        if model_name is not None and model_name not in ALL_MODELS:
            raise ApiError("The selected model is not allowed.", 400, "MODEL_NOT_SUPPORTED")
        matches, seen = [], set()
        upstream_status = "not_requested"
        if g.local_session["token"] and not re.search(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]", prompt):
            params = {"prompt": prompt}
            if model_name:
                params["model"] = model_name
            try:
                result = app.extensions["novelai_client"].suggest_tags(g.local_session["token"], params)
                tags = result.get("tags") if isinstance(result, dict) else result
                if not isinstance(tags, list) or any(
                    not isinstance(tag, dict) or not isinstance(tag.get("tag"), str) or not tag["tag"].strip()
                    for tag in tags
                ):
                    raise ValueError("invalid_tag_payload")
                upstream_status = "ok"
                for tag in tags[:20]:
                    name = tag["tag"].strip()
                    key = normalize_tag(name)
                    if key in seen:
                        continue
                    seen.add(key)
                    local = TAG_DATABASE.get(key)
                    matches.append({
                        "name": name, "tag_name": name,
                        "translation": local["translation"] if local else "",
                        "count": local["count"] if local else 0,
                        "group": local["group"] if local else "",
                        "d_category": local["group"] if local else "",
                        "source": "upstream",
                    })
            except (NovelAIUpstreamError, ValueError) as exc:
                upstream_status = "unavailable"
                app.logger.warning(
                    "event=tag_suggestion_upstream_failed error_type=%s local_fallback=true",
                    type(exc).__name__,
                )
        local_count = 0
        for key, tag in TAG_DATABASE.items():
            if key not in seen and (prompt in key or prompt in normalize_tag(tag["translation"])):
                matches.append({**tag, "source": "local"})
                seen.add(key)
                local_count += 1
                if local_count == 20:
                    break
        return jsonify({"tags": matches, "count": len(matches), "upstream_status": upstream_status})

    @app.post("/api/translate-tags")
    @session_required(csrf=True, allow_guest=True)
    def translate_tags() -> Response:
        """在本地词库中按完整英文标签批量查询中文含义。

        Args:
            None. JSON 的 tags 字段包含最多 1000 个标签。

        Returns:
            以规范化英文标签为键、中文含义为值的 translations 映射。
        """

        tags = _request_json().get("tags")
        if not isinstance(tags, list) or len(tags) > 1000 or any(
            not isinstance(tag, str) or len(tag) > 500 for tag in tags
        ):
            raise ApiError("tags 必须为字符串数组，最多 1000 项，每项最多 500 个字符。")
        translations = {}
        for tag in tags:
            key = normalize_tag(tag)
            entry = TAG_DATABASE.get(key)
            if entry and entry["translation"]:
                translations[key] = entry["translation"]
        return jsonify({"translations": translations})

    @app.get("/api/local/settings")
    @session_required(allow_guest=True)
    def get_settings() -> Response:
        """读取本地设置对象。"""

        settings = app.extensions["local_store"].read("settings")
        if not isinstance(settings, dict):
            raise LocalStoreError("settings has an invalid shape")
        _log_local_json("read", "settings", settings)
        return jsonify({"settings": settings})

    @app.put("/api/local/settings")
    @session_required(csrf=True, allow_guest=True)
    def put_settings() -> Response:
        """合并并原子保存本地设置，先确认生成目录可写。"""

        settings = _request_json().get("settings")
        if not isinstance(settings, dict):
            raise ApiError("settings must be a JSON object.")
        settings = {**app.extensions["local_store"].read("settings"), **settings}
        output_directory = settings.get("outputDirectory", "")
        if not isinstance(output_directory, str) or (output_directory and not Path(output_directory).is_absolute()):
            raise ApiError("outputDirectory must be an absolute local folder path.")
        if settings.get("inspirationSource", "default") not in {"default", "references", "outputs"}:
            raise ApiError("Invalid inspiration source.")
        library = app.extensions["image_library"]
        previous_directory = str(library.roots["outputs"])
        try:
            library.configure_output_dir(output_directory or None)
            saved = app.extensions["local_store"].write("settings", settings)
        except (OSError, ValueError, LocalStoreError, ExposableError):
            library.configure_output_dir(previous_directory)
            raise ApiError("The output folder or local settings could not be saved.", 400, "LOCAL_OUTPUT_DIRECTORY_INVALID")
        _log_local_json("write", "settings", saved)
        return jsonify({"settings": saved})

    @app.get("/api/local/random-prompts")
    @session_required(allow_guest=True)
    def get_random_prompts() -> Response:
        """读取本地随机提示词列表。"""

        prompts = app.extensions["local_store"].read("random-prompts")
        if not isinstance(prompts, dict):
            raise LocalStoreError("random-prompts has an invalid shape")
        _log_local_json("read", "random-prompts", prompts)
        return jsonify({"random_prompts": prompts})

    @app.put("/api/local/random-prompts")
    @session_required(csrf=True, allow_guest=True)
    def put_random_prompts() -> Response:
        """原子替换本地随机提示词列表。"""

        prompts = _request_json().get("random_prompts")
        if not isinstance(prompts, dict):
            raise ApiError("random_prompts must be a JSON object.")
        saved = app.extensions["local_store"].write("random-prompts", prompts)
        _log_local_json("write", "random-prompts", saved)
        return jsonify({"random_prompts": saved})

    @app.get("/api/local/notes")
    @session_required(allow_guest=True)
    def get_notes() -> Response:
        """读取全部本地笔记。"""

        notebook = app.extensions["local_store"].read_notebook()
        _log_local_json("read", "notes", notebook["notes"])
        return jsonify(notebook)

    @app.post("/api/local/works/archive-assets")
    @session_required(csrf=True, allow_guest=True)
    def stage_archive_asset() -> Response:
        """读取一张归档图片并生成供作品版本使用的独立快照。"""
        file = request.files.get("files")
        if not file:
            raise ApiError("A snapshot file is required.")
        content = file.read(32 * 1024 * 1024 + 1)
        if not content or len(content) > 32 * 1024 * 1024:
            raise ApiError("Invalid snapshot size.")
        return jsonify(app.extensions["image_library"].versions.stage_archive_asset(content))

    @app.post("/api/local/works/archive")
    @session_required(csrf=True, allow_guest=True)
    def restore_work_archive() -> Response:
        """使用已验证的快照，一次恢复归档中的全部作品和版本。"""
        return jsonify(app.extensions["image_library"].versions.restore_archive(_request_json()))

    @app.get("/api/local/works")
    @session_required(allow_guest=True)
    def works_list() -> Response:
        """读取本机作品摘要，图片始终通过受保护快照地址展示。"""
        return jsonify({"works": app.extensions["image_library"].versions.list_works()})

    @app.post("/api/local/works")
    @session_required(csrf=True, allow_guest=True)
    def works_create() -> Response:
        """创建空作品，只有附带图库图片时才同时创建首版。"""
        return jsonify(app.extensions["image_library"].versions.create_work(_request_json()))

    @app.post("/api/local/works/batch-delete")
    @session_required(csrf=True, allow_guest=True)
    def works_delete() -> Response:
        """批量删除作品历史，保留图库原图。"""
        return jsonify(app.extensions["image_library"].versions.delete_works(_request_json().get("ids")))

    @app.get("/api/local/works/<work_id>")
    @session_required(allow_guest=True)
    def work_detail(work_id: str) -> Response:
        """读取作品的不可变参数、图片与分支父节点。"""
        return jsonify(app.extensions["image_library"].versions.get_work(work_id))

    @app.patch("/api/local/works/<work_id>")
    @session_required(csrf=True, allow_guest=True)
    def work_rename(work_id: str) -> Response:
        """重命名作品，不改写已有版本。"""
        return jsonify({"work": app.extensions["image_library"].versions.rename_work(work_id, _request_json().get("title"))})

    @app.patch("/api/local/works/<work_id>/blueprint")
    @session_required(csrf=True, allow_guest=True)
    def work_blueprint_update(work_id: str) -> Response:
        """保存作品画布布局与备注，版本参数和图片快照保持不变。"""
        return jsonify({"blueprint": app.extensions["image_library"].versions.save_blueprint(work_id, _request_json())})

    @app.post("/api/local/works/<work_id>/versions")
    @session_required(csrf=True, allow_guest=True)
    def version_create(work_id: str) -> Response:
        """从选定父节点提交参数或恢复历史，始终追加一个新版本。"""
        return jsonify(app.extensions["image_library"].versions.create_version(work_id, _request_json()))

    @app.get("/api/local/works/<work_id>/versions/<version_id>")
    @session_required(allow_guest=True)
    def version_detail(work_id: str, version_id: str) -> Response:
        """读取单个版本的完整参数，工作台直接通过会话接口恢复图像输入。"""
        return jsonify(app.extensions["image_library"].versions.get_version(work_id, version_id))

    @app.patch("/api/local/works/<work_id>/versions/<version_id>")
    @session_required(csrf=True, allow_guest=True)
    def version_message_update(work_id: str, version_id: str) -> Response:
        """编辑节点改动说明，其他历史内容保持不变。"""
        return jsonify({"version": app.extensions["image_library"].versions.update_message(work_id, version_id, _request_json())})

    @app.get("/api/local/gallery/<image_id>/versions")
    @session_required(allow_guest=True)
    def image_versions(image_id: str) -> Response:
        """读取图片在各个作品中的使用历史，原图移除后记录仍保留。"""
        return jsonify(app.extensions["image_library"].versions.image_versions(image_id))

    @app.get("/api/local/versions/assets/<asset_id>")
    @app.get("/api/local/versions/assets/<asset_id>/thumbnail")
    @session_required(allow_guest=True)
    def version_asset(asset_id: str) -> Response:
        """按内容 ID 读取历史原图或缩略图，不开放任意系统路径。"""
        path = app.extensions["image_library"].versions.asset_path(asset_id, thumbnail=request.path.endswith("/thumbnail"))
        response = send_file(path, conditional=True)
        response.headers["Cache-Control"] = "private, no-cache"
        return response

    @app.get("/api/local/gallery")
    @session_required(allow_guest=True)
    def gallery_list() -> Response:
        """按来源分页读取本机图库，返回缩略图地址而不返回原图数据。"""
        source = request.args.get("source", "references")
        if source not in {"references", "outputs"}:
            raise ApiError("Invalid gallery source.")
        try:
            offset = int(request.args.get("offset", 0))
            limit = int(request.args.get("limit", 60))
        except ValueError as exc:
            raise ApiError("Invalid gallery pagination.") from exc
        if offset < 0 or not 1 <= limit <= 120 or offset % limit:
            raise ApiError("Invalid gallery pagination.")
        library = app.extensions["image_library"]
        # 首屏和刷新发现磁盘新增图片，继续翻页只查索引，避免反复遍历大图库。
        scan = library.scan(source) if offset == 0 else {}
        result = search_images(library, source=source, offset=offset, limit=limit, project_id=request.args.get("project_id", ""),
                               group_id=request.args.get("group") or None, query=request.args.get("q", ""),
                               trashed=request.args.get("trash") == "true", model=request.args.get("model", ""),
                               orientation=request.args.get("orientation", ""), tags=request.args.get("tags", ""),
                               negative_tags=request.args.get("negative_tags", ""), sort=request.args.get("sort", "newest"),
                               similar_to=request.args.get("similar_to", ""), min_similarity=request.args.get("min_similarity", 0),
                               collection_id=request.args.get("collection_id", request.args.get("collection", "")))
        result["has_more"] = offset + len(result["items"]) < result["total"]
        result["errors"] = scan.get("errors", [])
        return jsonify(result)

    @app.get("/api/local/gallery/collections")
    @session_required(allow_guest=True)
    def gallery_collections() -> Response:
        """读取当前来源的智能收藏，收藏保存筛选条件而不复制图片。"""
        return jsonify({"collections": list_collections(app.extensions["image_library"], request.args.get("source"))})

    @app.post("/api/local/gallery/collections")
    @session_required(csrf=True, allow_guest=True)
    def gallery_collection_create() -> Response:
        """保存当前筛选条件，后续图片按同一条件自动加入结果。"""
        body = _request_json()
        return jsonify({"collection": create_collection(app.extensions["image_library"], body.get("source", "references"),
                                                        body.get("name", ""), body.get("filters", {}))})

    @app.delete("/api/local/gallery/collections/<collection_id>")
    @session_required(csrf=True, allow_guest=True)
    def gallery_collection_delete(collection_id: str) -> Response:
        """删除智能收藏定义，图库文件和普通分组不受影响。"""
        return jsonify({"deleted": delete_collection(app.extensions["image_library"], collection_id)})

    @app.get("/api/local/directories")
    @session_required(allow_guest=True)
    def local_directories() -> Response:
        """浏览用户选择的本机目录，仅返回子目录和导航入口，不读取文件内容。"""
        library = app.extensions["image_library"]
        suggested = library.data_dir / "metadata-exports"
        requested = request.args.get("path", "")
        if requested and not Path(requested).is_absolute():
            raise ApiError("Choose an absolute local folder path.", 400, "LOCAL_DIRECTORY_INVALID")
        path = Path(requested).resolve() if requested else suggested
        try:
            # 首次打开可展示尚未创建的建议目录；用户确认另存时才创建它。
            if not path.exists():
                if requested:
                    raise ApiError("The selected folder does not exist.", 404, "LOCAL_DIRECTORY_NOT_FOUND")
                directories = []
            elif not path.is_dir():
                raise ApiError("The selected path is not a folder.", 400, "LOCAL_DIRECTORY_INVALID")
            else:
                directories = [{"name": child.name, "path": str(child.resolve())}
                               for child in sorted(path.iterdir(), key=lambda child: child.name.casefold()) if child.is_dir()]
            roots = [{"name": "Home", "path": str(Path.home())}]
            if os.name == "nt":
                roots.extend({"name": f"{drive}:\\", "path": f"{drive}:\\"}
                             for drive in string.ascii_uppercase if Path(f"{drive}:\\").is_dir())
            else:
                roots.append({"name": "/", "path": "/"})
        except PermissionError as exc:
            raise ApiError("The selected folder cannot be read with the current permissions.", 403, "LOCAL_DIRECTORY_FORBIDDEN") from exc
        except OSError as exc:
            raise ApiError(f"The selected folder could not be read: {exc}", 400, "LOCAL_DIRECTORY_INVALID") from exc
        return jsonify({"path": str(path), "parent": str(path.parent) if path.parent != path else None,
                        "directories": directories, "roots": roots, "suggested_export_directory": str(suggested)})

    @app.post("/api/local/gallery/import")
    @session_required(csrf=True, allow_guest=True)
    def gallery_import() -> Response:
        """逐张导入上传图像，标题和提示词由图像元数据自动填写。"""
        files = request.files.getlist("files")
        if not files or len(files) > 30:
            raise ApiError("Upload between 1 and 30 images at a time.")
        try:
            archive_entry = json.loads(request.form.get("archive_entry") or "{}")
        except ValueError as exc:
            raise ApiError("Invalid archive entry.") from exc
        if not isinstance(archive_entry, dict) or (archive_entry and
                not re.fullmatch(r"archive_[a-f0-9]{64}", str(archive_entry.get("restore_id", "")))):
            raise ApiError("Invalid archive entry.")
        items, errors = [], []
        for upload in files:
            try:
                raw = upload.read(30 * 1024 * 1024 + 1)
                if len(raw) > 30 * 1024 * 1024:
                    raise ValueError("Image exceeds 30 MiB.")
                items.append(app.extensions["image_library"].import_image(
                    raw, upload.filename or "image", source=request.form.get("source", "references"),
                    group_id=request.form.get("group_id") or None, title=archive_entry.get("title", ""),
                    prompt=archive_entry.get("prompt"), negative_prompt=archive_entry.get("negative_prompt"),
                    style_prompt=archive_entry.get("style_prompt", ""), parameters=archive_entry.get("parameters"),
                    image_id=archive_entry.get("restore_id"), archived_at=archive_entry.get("created_at")))
            except (OSError, ValueError, LocalStoreError, ExposableError, sqlite3.Error) as exc:
                errors.append({"filename": upload.filename, "error": str(exc)})
        return jsonify({"items": items, "errors": errors})

    @app.get("/api/local/gallery/<image_id>")
    @session_required(allow_guest=True)
    def gallery_detail(image_id: str) -> Response:
        """按需读取当前图像的提示词、画风和参数。"""
        return jsonify(app.extensions["image_library"].get_image(image_id))

    @app.patch("/api/local/gallery/<image_id>")
    @session_required(csrf=True, allow_guest=True)
    def gallery_update(image_id: str) -> Response:
        """编辑图库索引中的说明、画风和分组，保留图像原文件。"""
        return jsonify(app.extensions["image_library"].update_image(image_id, _request_json()))

    @app.get("/api/local/gallery/<image_id>/file")
    @app.get("/api/local/gallery/<image_id>/thumbnail")
    @session_required(allow_guest=True)
    def gallery_file(image_id: str) -> Response:
        """只通过索引 ID 提供当前图库中的图像，拒绝浏览任意系统路径。"""
        path = app.extensions["image_library"].image_path(image_id, thumbnail=request.path.endswith("/thumbnail"))
        response = send_file(path, conditional=True)
        response.headers["Cache-Control"] = "private, no-cache"
        return response

    @app.get("/api/local/gallery/groups")
    @session_required(allow_guest=True)
    def gallery_groups() -> Response:
        """读取当前图库来源的本地分组。"""
        return jsonify({"groups": app.extensions["image_library"].list_groups(request.args.get("source", "references"))})

    @app.post("/api/local/gallery/groups")
    @session_required(csrf=True, allow_guest=True)
    def gallery_create_group() -> Response:
        """创建一个本地虚拟分组，不移动原始图片文件。"""
        body = _request_json()
        return jsonify(app.extensions["image_library"].create_group(body.get("name", ""), source=body.get("source", "references")))

    @app.post("/api/local/gallery/batch")
    @session_required(csrf=True, allow_guest=True)
    def gallery_batch() -> Response:
        """逐项执行分组、回收、恢复或元数据另存，并报告部分失败。"""
        body = _request_json()
        ids = body.get("ids")
        action = body.get("action")
        if not isinstance(ids, list) or not ids or len(ids) > 200 or any(not isinstance(value, str) for value in ids):
            raise ApiError("Select between 1 and 200 images.")
        if action not in {"group", "trash", "restore", "export", "delete"}:
            raise ApiError("Invalid gallery action.")
        if action == "export" and body.get("mode") not in {"edit", "strip"}:
            raise ApiError("Choose edit or strip for metadata export.")
        library = app.extensions["image_library"]
        items, succeeded, errors = [], [], []
        for image_id in dict.fromkeys(ids):
            try:
                if action == "group":
                    result = library.update_image(image_id, {"group_id": body.get("group_id") or None})
                elif action == "trash":
                    result = library.trash_image(image_id)
                elif action == "restore":
                    result = library.restore_image(image_id)
                elif action == "delete":
                    result = library.delete_trashed_image(image_id)
                else:
                    result = library.save_metadata_copy(
                        image_id, parameters=body.get("parameters"), clear=body["mode"] == "strip",
                        metadata_document=body.get("metadata_document"),
                        output_directory=body.get("output_directory"),
                        template_metadata_document=body.get("template_metadata_document"),
                        template_original_document=body.get("template_original_document"),
                    )
                if result is not None:
                    items.append(result)
                succeeded.append(image_id)
            except (OSError, ValueError, LocalStoreError, ExposableError, sqlite3.Error) as exc:
                errors.append({"id": image_id, "error": str(exc)})
        return jsonify({"items": items, "succeeded": succeeded, "errors": errors})

    @app.get("/api/local/inference")
    @session_required(allow_guest=True)
    def inference_status() -> Response:
        """返回本机 Python 推理环境和模型缓存状态。"""
        return jsonify(app.extensions["local_inference"].status(g.local_session_id))

    @app.post("/api/local/inference/jobs")
    @session_required(csrf=True, allow_guest=True)
    def start_inference_job() -> tuple[Response, int]:
        """启动下载、加载或图像处理；图库输入只按受保护的图片 ID 读取。"""
        payload = _request_json()
        if payload.get("action") == "comic-lettering" and payload.get("image_id") is not None:
            image_id = payload["image_id"]
            if not isinstance(image_id, str) or not image_id:
                raise ApiError("Choose a gallery image.", 400, "LOCAL_IMAGE_INVALID")
            path = app.extensions["image_library"].image_path(image_id)
            if path.stat().st_size > 20 * 1024 * 1024:
                raise ApiError("The image is too large.", 400, "IMAGE_TOO_LARGE")
            payload["image"] = base64.b64encode(path.read_bytes()).decode("ascii")
        job = app.extensions["local_inference"].start(g.local_session_id, payload)
        return jsonify(job), 202

    @app.get("/api/local/inference/jobs/<job_id>")
    @session_required(allow_guest=True)
    def get_inference_job(job_id: str) -> Response:
        """读取本会话的后台任务及结果。"""
        return jsonify(app.extensions["local_inference"].get_job(job_id, g.local_session_id))

    @app.post("/api/local/inference/jobs/<job_id>/cancel")
    @session_required(csrf=True, allow_guest=True)
    def cancel_inference_job(job_id: str) -> Response:
        """取消本会话任务，保存阶段已开始时等待保存完成。"""
        return jsonify(app.extensions["local_inference"].cancel(job_id, g.local_session_id))

    @app.post("/api/local/inference/release")
    @session_required(csrf=True, allow_guest=True)
    def release_inference_model() -> Response:
        """释放空闲模型内存，不删除已下载的模型文件。"""
        app.extensions["local_inference"].release()
        return jsonify({"released": True})

    @app.post("/api/local/note-groups")
    @app.put("/api/local/note-groups/<group_id>")
    @app.delete("/api/local/note-groups/<group_id>")
    @session_required(csrf=True, allow_guest=True)
    def change_note_group(group_id: str | None = None) -> Response:
        """原子创建、重命名或删除分组；删除时保留词条并移回未分组。"""
        payload = _request_json() if request.method != "DELETE" else {}
        action = request.method

        def change(book: dict) -> dict:
            groups = book["groups"]
            if action == "POST":
                groups.append({"id": uuid.uuid4().hex, "name": payload.get("name"), "parent_id": payload.get("parent_id")})
            else:
                target = next((group for group in groups if group["id"] == group_id), None)
                if target is None:
                    raise ApiError("The group was not found.", 404, "NOTE_GROUP_NOT_FOUND")
                if action == "PUT":
                    target["name"] = payload.get("name")
                else:
                    removed = {group_id}
                    # 最大三级，但导入数组无需父级在前，按完整树寻找后代。
                    for _ in range(3):
                        removed.update(group["id"] for group in groups if group.get("parent_id") in removed)
                    book["groups"] = [group for group in groups if group["id"] not in removed]
                    for note in book["notes"]:
                        if note.get("group_id") in removed:
                            note["group_id"] = None
            return validate_note_groups(book)

        return jsonify(app.extensions["local_store"].mutate_notebook(change))

    @app.post("/api/local/notes/batch")
    @session_required(csrf=True, allow_guest=True)
    def batch_notes() -> Response:
        """批量移动或删除词条，任一标题不存在时整次操作失败。"""
        payload = _request_json()
        titles = payload.get("titles")
        action = payload.get("action")
        if action not in {"move", "delete"} or not isinstance(titles, list) or not titles or not all(isinstance(title, str) for title in titles):
            raise ApiError("Choose note titles and a move or delete action.")

        def change(book: dict) -> dict:
            selected = set(titles)
            if not selected.issubset({note["title"] for note in book["notes"]}):
                raise ApiError("A selected note was not found.", 404, "NOTE_NOT_FOUND")
            if action == "delete":
                book["notes"] = [note for note in book["notes"] if note["title"] not in selected]
            else:
                for note in book["notes"]:
                    if note["title"] in selected:
                        note["group_id"] = payload.get("group_id")
            return validate_note_groups(book)

        return jsonify(app.extensions["local_store"].mutate_notebook(change))

    @app.post("/api/local/notes/import")
    @session_required(csrf=True, allow_guest=True)
    def import_notes() -> Response:
        """一次合并旧数组或含分组的导出文件；冲突和无效引用不会部分导入。"""
        content = _request_json().get("content")
        if isinstance(content, list):
            content = {"texts": content, "groups": []}
        if not isinstance(content, dict) or not isinstance(content.get("texts"), list):
            raise ApiError("Import a notes array or an object containing texts and groups.")
        imported_groups = copy.deepcopy(content.get("groups", []))
        validate_groups(imported_groups)
        prepared = [_prepare_note(note) for note in content["texts"]]

        def change(book: dict) -> dict:
            # 导入的新分组使用本地 ID，避免两份文件恰好用了相同 ID 后错误归组。
            group_ids = {group["id"]: uuid.uuid4().hex for group in imported_groups}
            for group in imported_groups:
                book["groups"].append({**group, "id": group_ids[group["id"]], "parent_id": group_ids.get(group.get("parent_id"))})
            titles = {note["title"] for note in book["notes"]}
            for note in prepared:
                if note["title"] in titles:
                    raise ApiError("A note with this title already exists.", 409, "NOTE_TITLE_EXISTS")
                titles.add(note["title"])
                note["id"] = uuid.uuid4().hex
                original_group = note.get("group_id")
                if original_group is not None:
                    if not isinstance(original_group, str) or original_group not in group_ids:
                        raise NotebookValidationError("The imported note group does not exist.")
                    note["group_id"] = group_ids[original_group]
                book["notes"].append(note)
            return validate_note_groups(book)

        return jsonify(app.extensions["local_store"].mutate_notebook(change))

    @app.post("/api/local/notes")
    @session_required(csrf=True, allow_guest=True)
    def create_note() -> tuple[Response, int]:
        """新增一条带 opaque ID 的本地笔记。"""

        note = _prepare_note(_request_json().get("note"))
        note.setdefault("created_at", time.time())

        def append_note(notes: Any) -> list[Any]:
            """在 notes 集合锁内完成唯一性检查与追加。"""

            if not isinstance(notes, list):
                raise LocalStoreError("notes has an invalid shape")
            if any(isinstance(item, dict) and item.get("id") == note["id"] for item in notes):
                raise ApiError("A note with this id already exists.", 409, "NOTE_ALREADY_EXISTS")
            if any(isinstance(item, dict) and item.get("title") == note["title"] for item in notes):
                raise ApiError("A note with this title already exists.", 409, "NOTE_TITLE_EXISTS")
            notes.append(note)
            return notes

        saved_notes = app.extensions["local_store"].mutate_notebook(
            lambda book: validate_note_groups({"notes": append_note(book["notes"]), "groups": book["groups"]})
        )["notes"]
        _log_local_json("create", "notes", saved_notes)
        return jsonify({"note": note}), 201

    @app.put("/api/local/notes")
    @session_required(csrf=True, allow_guest=True)
    def update_note() -> Response:
        """按 ID/原标题更新笔记，或用 notes 数组事务化完整导入。"""

        payload = _request_json()
        if "notes" in payload:
            imported = payload["notes"]
            if not isinstance(imported, list):
                raise ApiError("notes must be a JSON array.")
            prepared_notes = [_prepare_note(note) for note in imported]
            note_ids = [note["id"] for note in prepared_notes]
            note_titles = [note["title"] for note in prepared_notes]
            if len(set(note_ids)) != len(note_ids):
                raise ApiError("Imported note ids must be unique.", 409, "NOTE_ALREADY_EXISTS")
            if len(set(note_titles)) != len(note_titles):
                raise ApiError("Imported note titles must be unique.", 409, "NOTE_TITLE_EXISTS")
            saved_book = app.extensions["local_store"].mutate_notebook(
                lambda book: validate_note_groups({"notes": prepared_notes, "groups": payload.get("groups", book["groups"])})
            )
            saved_notes = saved_book["notes"]
            _log_local_json("import", "notes", saved_notes)
            return jsonify(saved_book)

        note_payload = payload.get("note")
        if not isinstance(note_payload, dict):
            raise ApiError("note must be a JSON object.")
        updated: dict[str, Any] = {}

        def replace_note(notes: Any) -> list[Any]:
            """在 notes 集合锁内查找并完整替换一条笔记。"""

            if not isinstance(notes, list):
                raise LocalStoreError("notes has an invalid shape")
            note_id = note_payload.get("id")
            if note_id is not None:
                if not isinstance(note_id, str) or not note_id.strip():
                    raise ApiError("note.id must be a non-empty string.")
                positions = [
                    index for index, existing in enumerate(notes)
                    if isinstance(existing, dict) and existing.get("id") == note_id
                ]
            else:
                original_title = payload.get("original_title")
                if not isinstance(original_title, str) or not original_title.strip():
                    raise ApiError("note.id or original_title is required.")
                positions = [
                    index for index, existing in enumerate(notes)
                    if isinstance(existing, dict) and existing.get("title") == original_title
                ]
            if not positions:
                raise ApiError("The note was not found.", 404, "NOTE_NOT_FOUND")
            if len(positions) != 1:
                raise ApiError("The note selector is ambiguous.", 409, "NOTE_AMBIGUOUS")

            position = positions[0]
            existing = notes[position]
            saved_note = _prepare_note({**existing, **note_payload}, existing.get("id"))
            if any(
                index != position
                and isinstance(item, dict)
                and item.get("title") == saved_note["title"]
                for index, item in enumerate(notes)
            ):
                raise ApiError("A note with this title already exists.", 409, "NOTE_TITLE_EXISTS")
            notes[position] = saved_note
            updated["note"] = saved_note
            return notes

        saved_notes = app.extensions["local_store"].mutate_notebook(
            lambda book: validate_note_groups({"notes": replace_note(book["notes"]), "groups": book["groups"]})
        )["notes"]
        _log_local_json("update", "notes", saved_notes)
        return jsonify({"note": updated["note"]})

    @app.delete("/api/local/notes")
    @session_required(csrf=True, allow_guest=True)
    def delete_note() -> Response:
        """优先按 ID，否则按原 UI 的唯一标题删除一条笔记。"""

        payload = _request_json()
        note_id = payload.get("id")

        def remove_note(notes: Any) -> list[Any]:
            """在 notes 集合锁内查找并删除一条笔记。"""

            if not isinstance(notes, list):
                raise LocalStoreError("notes has an invalid shape")
            if note_id is not None:
                if not isinstance(note_id, str) or not note_id.strip():
                    raise ApiError("A valid note id is required.")
                positions = [
                    index for index, item in enumerate(notes)
                    if isinstance(item, dict) and item.get("id") == note_id
                ]
            else:
                title = payload.get("title")
                if not isinstance(title, str) or not title.strip():
                    raise ApiError("A valid note id or title is required.")
                positions = [
                    index for index, item in enumerate(notes)
                    if isinstance(item, dict) and item.get("title") == title
                ]
            if not positions:
                raise ApiError("The note was not found.", 404, "NOTE_NOT_FOUND")
            if len(positions) != 1:
                raise ApiError("The note selector is ambiguous.", 409, "NOTE_AMBIGUOUS")
            return notes[:positions[0]] + notes[positions[0] + 1:]

        saved_notes = app.extensions["local_store"].mutate_notebook(
            lambda book: validate_note_groups({"notes": remove_note(book["notes"]), "groups": book["groups"]})
        )["notes"]
        _log_local_json("delete", "notes", saved_notes)
        return jsonify({"deleted": True})

    @app.get("/", defaults={"frontend_path": ""})
    @app.get("/<path:frontend_path>")
    def serve_frontend(frontend_path: str) -> Response | tuple[Response, int]:
        """安全提供 Next 静态导出，并为页面深链接回退到 index.html。"""

        if frontend_path == "api" or frontend_path.startswith("api/"):
            return _error_response(ApiError(
                "The API route was not found.",
                404,
                "API_ROUTE_NOT_FOUND",
            ))

        output_root = Path(app.config["FRONTEND_OUT_DIR"]).resolve()
        index_path = output_root / "index.html"
        if not index_path.is_file():
            return _error_response(ApiError(
                "The frontend static export is not available.",
                503,
                "FRONTEND_NOT_BUILT",
            ))

        candidates = []
        if frontend_path:
            candidates.extend([
                output_root / frontend_path,
                output_root / f"{frontend_path}.html",
                output_root / frontend_path / "index.html",
            ])
        else:
            candidates.append(index_path)

        for candidate in candidates:
            resolved = candidate.resolve()
            if resolved.is_relative_to(output_root) and resolved.is_file():
                response = send_file(resolved, conditional=True)
                if frontend_path.startswith("tag-search/") and resolved.name.endswith(".bin.gz"):
                    response.headers.pop("Content-Encoding", None)
                return response

        # 缺失的静态资源不能回退为 HTML，否则浏览器会把 index 当作 JS/CSS。
        if frontend_path.startswith("_next/") or Path(frontend_path).suffix:
            return _error_response(ApiError(
                "The static file was not found.",
                404,
                "STATIC_FILE_NOT_FOUND",
            ))
        return send_file(index_path, conditional=True)

    app.logger.info(
        "event=service_initialized bind=%s:%d threads=4 storage=local_json+sqlite+image_files "
        "frontend_built=%s upstream_host=image.novelai.net upstream_timeout_seconds=%.1f",
        app.config["HOST"],
        app.config["PORT"],
        str((Path(app.config["FRONTEND_OUT_DIR"]) / "index.html").is_file()).lower(),
        float(app.config["UPSTREAM_TIMEOUT_SECONDS"]),
    )
    return app


def main() -> None:
    """使用 Waitress 在固定 loopback 地址启动本地 API。"""

    from waitress import serve

    app = create_app()
    serve(
        app,
        host=app.config["HOST"],
        port=int(app.config["PORT"]),
        threads=4,
        clear_untrusted_proxy_headers=True,
    )


if __name__ == "__main__":
    main()
