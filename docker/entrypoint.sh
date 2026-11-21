#!/bin/sh
# 容器入口：把 /data 下需要的目录建好，然后交给 CMD（node src/server.mjs）。
set -e

# custom-providers：设置页填的厂商 key 与自定义服务（DIMENSIO_DATA_DIR 下的默认位置，空目录不妨碍从搬家数据补进来）
mkdir -p \
  "$HOME" \
  /data/dimensio/sessions /data/dimensio/memory /data/dimensio/knowledge /data/dimensio/workspace \
  "${DIMENSIO_DATA_DIR:-/data/dimensio}/custom-providers"

# dimensio 的 key 文件：不存在就放一个空的（key 也可以直接写在 compose 的 .env 里，或在 dimensio 设置里填）
[ -f "$HARNESS_ENV_FILE" ] || : > "$HARNESS_ENV_FILE"

if [ ! -f /data/config.json ]; then
  cli="${BRIDGE_CLI:-docker compose exec bridge node src/cli.mjs}"
  echo "──────────────────────────────────────────────────────────────"
  echo " 首次启动：正在生成 /data/config.json 与访问令牌（数据卷里，重建镜像不丢）。"
  echo " 手机扫码配对：$cli pair --wait"
  echo " 访问地址与令牌：$cli access    /    $cli show-token"
  echo " 给谁用：$( [ "${BRIDGE_AUDIENCE:-}" = shared ] && echo '也给别人用（BRIDGE_AUDIENCE=shared）' || echo '只给我自己（要开注册与邀请，在 .env 设 BRIDGE_AUDIENCE=shared）')"
  echo "──────────────────────────────────────────────────────────────"
fi

exec "$@"
