#!/usr/bin/env bash
set -euo pipefail

URL="${SEEDAGENT_NOTIFY_URL:-http://127.0.0.1:${PORT:-3000}/api/extensions/notify}"
MESSAGE=""
TITLE=""
TYPE="info"
SESSION_ID=""
EXPLICIT_TOKEN=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url)
      URL="$2"
      shift 2
      ;;
    --message)
      MESSAGE="$2"
      shift 2
      ;;
    --title)
      TITLE="$2"
      shift 2
      ;;
    --type)
      TYPE="$2"
      shift 2
      ;;
    --session-id)
      SESSION_ID="$2"
      shift 2
      ;;
    --token)
      EXPLICIT_TOKEN="$2"
      shift 2
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [[ -z "${MESSAGE// }" ]]; then
  echo "message is required" >&2
  exit 1
fi

case "$TYPE" in
  info|warning|error)
    ;;
  *)
    echo "invalid notification type: $TYPE" >&2
    exit 1
    ;;
esac

trim_ws() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

TOKEN="$(trim_ws "$EXPLICIT_TOKEN")"
if [[ -z "$TOKEN" ]]; then
  TOKEN="$(trim_ws "${BEARER_TOKEN:-}")"
fi
if [[ -z "$TOKEN" ]]; then
  TOKEN="$(trim_ws "${SEEDAGENT_NOTIFY_TOKEN:-}")"
fi

# 所有目标（含回环）都强制 Bearer：服务端不再豁免回环来源——SSH 反向隧道在本进程
# 内以 127.0.0.1 中继转发公网请求，按来源豁免等于对公网开放匿名通知注入。
# 服务端已废除默认 token，未提供有效凭据时直接拒绝发送并报错退出。
if [[ -z "$TOKEN" ]]; then
  echo "Error: BEARER_TOKEN or SEEDAGENT_NOTIFY_TOKEN (or --token) is required" >&2
  exit 1
fi

json_escape() {
  printf '%s' "$1" | sed \
    -e 's/\\/\\\\/g' \
    -e 's/"/\\"/g' \
    -e ':a' -e 'N' -e '$!ba' \
    -e 's/\r/\\r/g' \
    -e 's/\n/\\n/g' \
    -e 's/\t/\\t/g'
}

PAYLOAD="{\"message\":\"$(json_escape "$MESSAGE")\",\"type\":\"$(json_escape "$TYPE")\""
if [[ -n "$TITLE" ]]; then
  PAYLOAD+=",\"title\":\"$(json_escape "$TITLE")\""
fi
if [[ -n "$SESSION_ID" ]]; then
  PAYLOAD+=",\"sessionId\":\"$(json_escape "$SESSION_ID")\""
fi
PAYLOAD+="}"

CURL_ARGS=(
  --silent
  --show-error
  # 禁跟随重定向：自定义 Authorization 头会被 curl 原样重放给重定向目标，
  # 通知 URL 受配置/参数影响，302 跨主机 = 主 API 令牌外泄；回环自调用无需 302
  --max-redirs 0
  --request POST
  --header 'content-type: application/json'
  --data "$PAYLOAD"
)

CURL_ARGS+=(--header "Authorization: Bearer $TOKEN")

RESPONSE=$(curl "${CURL_ARGS[@]}" --write-out $'\n%{http_code}' "$URL")
STATUS=${RESPONSE##*$'\n'}
BODY=${RESPONSE%$'\n'*}

if [[ "$STATUS" -lt 200 || "$STATUS" -ge 300 ]]; then
  echo "notify request failed ($STATUS): $BODY" >&2
  exit 1
fi

echo "Notification sent to $URL"
