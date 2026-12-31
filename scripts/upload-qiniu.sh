#!/usr/bin/env bash
# Upload Vite build static assets (assets/, fonts/, avatars/) to Qiniu Kodo via qshell
# and optionally refresh non-hashed CDN URLs.
#
# Required env vars (never hardcode secrets):
#   QINIU_ACCESS_KEY   - Qiniu AccessKey
#   QINIU_SECRET_KEY   - Qiniu SecretKey
#   QINIU_BUCKET       - Target Kodo bucket name
#
# Optional env vars:
#   QINIU_CDN_DOMAIN   - Bound HTTPS CDN domain, e.g. https://cdn.example.com
#   QINIU_KEY_PREFIX   - Object key prefix in bucket, e.g. mylubaobao/ (default: empty)
#   QINIU_DIST_DIR     - Local build output directory (default: dist)
#   QINIU_THREAD_COUNT - Upload concurrency for qshell qupload2 (default: 10)
#   QINIU_REFRESH_CDN  - Set to 0 to skip CDN refresh (default: 1 when QINIU_CDN_DOMAIN is set)
#
# Usage:
#   bash scripts/upload-qiniu.sh [--dry-run]

set -euo pipefail

DRY_RUN=0
if [[ "${1:-}" == "--dry-run" ]]; then
  DRY_RUN=1
fi

DIST_DIR="${QINIU_DIST_DIR:-dist}"
THREAD_COUNT="${QINIU_THREAD_COUNT:-10}"
KEY_PREFIX="${QINIU_KEY_PREFIX:-}"
CDN_DOMAIN="${QINIU_CDN_DOMAIN:-}"
REFRESH_CDN="${QINIU_REFRESH_CDN:-1}"

# Normalize prefix (no leading slash; trailing slash if non-empty)
KEY_PREFIX="${KEY_PREFIX#/}"
if [[ -n "$KEY_PREFIX" && "$KEY_PREFIX" != */ ]]; then
  KEY_PREFIX="${KEY_PREFIX}/"
fi
CDN_DOMAIN="${CDN_DOMAIN%/}"
# cdnrefresh requires full URLs with scheme; test domains are http-only
if [[ -n "$CDN_DOMAIN" && "$CDN_DOMAIN" != http://* && "$CDN_DOMAIN" != https://* ]]; then
  CDN_DOMAIN="http://${CDN_DOMAIN}"
fi

if [[ ! -d "$DIST_DIR" ]]; then
  echo "Error: build output directory '$DIST_DIR' not found. Run 'npm run build' first." >&2
  exit 1
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] Source directory: $DIST_DIR"
  echo "[dry-run] Bucket: ${QINIU_BUCKET:-<unset>}"
  echo "[dry-run] Key prefix: ${KEY_PREFIX:-<root>}"
  echo "[dry-run] CDN domain: ${CDN_DOMAIN:-<unset>}"
  echo "[dry-run] Files to upload (skipping .html and .map):"
  find "$DIST_DIR" -type f ! -name '*.html' ! -name '*.map' | sort | sed "s|^${DIST_DIR}/|  ${KEY_PREFIX}|"
  exit 0
fi

if ! command -v qshell >/dev/null 2>&1; then
  echo "Error: qshell CLI not found in PATH." >&2
  echo "Install qshell from https://github.com/qiniu/qshell/releases or via qiniu/skills." >&2
  exit 127
fi

: "${QINIU_ACCESS_KEY:?QINIU_ACCESS_KEY is required}"
: "${QINIU_SECRET_KEY:?QINIU_SECRET_KEY is required}"
: "${QINIU_BUCKET:?QINIU_BUCKET is required}"

# Isolate qshell config in a temporary directory so credentials are never persisted on disk.
TMP_DIR="$(mktemp -d)"
chmod 700 "$TMP_DIR"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

export QSHELL_CONFIG_DIR="$TMP_DIR/qshell"
mkdir -p "$QSHELL_CONFIG_DIR"

echo "Configuring temporary qshell account..."
# Never echo AK/SK; redirect output to avoid leaking sensitive info.
qshell account "$QINIU_ACCESS_KEY" "$QINIU_SECRET_KEY" "mylubaobao-deploy" --overwrite >/dev/null

UPLOAD_ARGS=(
  qupload2
  --src-dir "$DIST_DIR"
  --bucket "$QINIU_BUCKET"
  --skip-suffixes ".html,.map"
  --overwrite
  --check-hash
  --thread-count "$THREAD_COUNT"
  --log-level info
)

if [[ -n "$KEY_PREFIX" ]]; then
  UPLOAD_ARGS+=(--key-prefix "$KEY_PREFIX")
fi

echo "Uploading static assets from '$DIST_DIR' to bucket '$QINIU_BUCKET' (prefix: '${KEY_PREFIX:-<root>}')..."
qshell "${UPLOAD_ARGS[@]}"

if [[ -n "$CDN_DOMAIN" && "$REFRESH_CDN" != "0" ]]; then
  REFRESH_FILE="$TMP_DIR/cdn-refresh.txt"
  : > "$REFRESH_FILE"
  # Non-hashed entry files that may change across releases
  for rel in "fonts/fonts.css" "assets/participant-ppt.js"; do
    if [[ -f "$DIST_DIR/$rel" ]]; then
      echo "${CDN_DOMAIN}/${KEY_PREFIX}${rel}" >> "$REFRESH_FILE"
    fi
  done

  if [[ -s "$REFRESH_FILE" ]]; then
    echo "Refreshing non-hashed CDN URLs:"
    cat "$REFRESH_FILE"
    qshell cdnrefresh -i "$REFRESH_FILE" || echo "CDN refresh failed (non-fatal, assets already uploaded)"
  fi
fi

echo "Qiniu Kodo static asset upload completed."
