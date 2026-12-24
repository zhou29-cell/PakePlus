#!/usr/bin/env bash
# 图文取字 - Linux 启动脚本（统信 UOS / 麒麟 / 其他发行版）
# 用法：在本目录执行  bash 启动软件.sh

cd "$(dirname "$0")" || exit 1
PORT=8737

if command -v python3 >/dev/null 2>&1; then
  PY=python3
elif command -v python >/dev/null 2>&1; then
  PY=python
else
  echo "未找到 python，请安装 python3 后再运行。"
  exit 1
fi

echo "正在启动本地服务 http://127.0.0.1:$PORT/index.html"
$PY -m http.server $PORT --bind 127.0.0.1 >/dev/null 2>&1 &
PID=$!
sleep 1

if command -v xdg-open >/dev/null 2>&1; then
  xdg-open "http://127.0.0.1:$PORT/index.html" >/dev/null 2>&1 &
else
  echo "请手动在浏览器中打开 http://127.0.0.1:$PORT/index.html"
fi

echo "使用完毕后按 Ctrl+C 结束服务。"
wait $PID
