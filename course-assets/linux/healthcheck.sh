#!/usr/bin/env bash
set -e
out="$HOME/to-linux/evidence"
mkdir -p "$out"
report="$out/health-$(date +%Y%m%d-%H%M%S).txt"
{
  date -Is
  hostname
  df -h /
  free -h
  if systemctl is-active --quiet nginx; then
    echo "nginx=active"
  else
    echo "nginx=inactive"
  fi
} > "$report"
printf 'Saved %s\n' "$report"
