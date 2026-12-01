"""华为云原生基础服务适配层（DCS Redis 缓存/限流 + OBS 对象存储）。

设计原则：
1. 未配置云凭据时自动静默降级，不阻断本地开发、CI 与离线单测；
2. 任何云端网络抖动均在适配层安全收敛并记录脱敏日志，绝不向日志或接口回显密码、AK/SK；
3. 提供只读脱敏探活状态，便于云端运维自检与健康监控。
"""

from .ai_rate_limit import enforce_ai_rate_limit, extract_client_ip
from .dcs_redis import DcsRedisClient, get_redis_client, reset_redis_client
from .obs_storage import ObsStorageClient, get_obs_client, reset_obs_client

__all__ = [
    "DcsRedisClient",
    "ObsStorageClient",
    "enforce_ai_rate_limit",
    "extract_client_ip",
    "get_obs_client",
    "get_redis_client",
    "reset_obs_client",
    "reset_redis_client",
]
