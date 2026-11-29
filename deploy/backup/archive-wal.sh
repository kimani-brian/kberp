#!/usr/bin/env bash
# Copy archived WAL segments off the host. Dry-run by default so nobody
# assumes a remote is configured when it is not.
#
#   KB_WAL_SOURCE=/var/lib/docker/volumes/kberp_wal-archive/_data \
#   KB_WAL_TARGET=remote:kberp/wal \
#   ./deploy/backup/archive-wal.sh --apply
#
# Requires rclone on the host and a configured remote. The destination must be
# versioned/object storage on a different failure domain from the database.
set -euo pipefail

SOURCE=${KB_WAL_SOURCE:-/var/lib/docker/volumes/kberp_wal-archive/_data}
TARGET=${KB_WAL_TARGET:-}
APPLY=0

for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    -h|--help)
      echo "usage: $0 [--apply]  (default: dry run)"
      exit 0
      ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

if [[ -z "$TARGET" ]]; then
  echo "set KB_WAL_TARGET to an rclone remote path" >&2
  exit 2
fi
if [[ ! -d "$SOURCE" ]]; then
  echo "WAL archive directory not found: $SOURCE" >&2
  exit 2
fi
if ! command -v rclone >/dev/null 2>&1; then
  echo "rclone is required; install it on the backup host" >&2
  exit 2
fi

FLAGS=(--min-size 1 --transfers 4 --checkers 4)
if [[ "$APPLY" -eq 0 ]]; then
  FLAGS+=(--dry-run)
  echo "DRY RUN - pass --apply to copy"
else
  echo "Copying archived WAL to $TARGET"
fi

rclone copy "$SOURCE" "$TARGET" "${FLAGS[@]}"

if [[ "$APPLY" -eq 1 ]]; then
  echo "Verify with: rclone ls $TARGET | tail"
  echo "Keep the local archive until a restore from the remote has been rehearsed."
fi
