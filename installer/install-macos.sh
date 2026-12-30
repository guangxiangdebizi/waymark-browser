#!/bin/bash
# Installs Waymark Browser on a Mac that has nothing prepared: no Homebrew, Xcode, Python or Node.js, and no administrator
# password. Run it again to update. Everything it adds: ~/.waymark, Waymark.app in Applications, ~/.local/bin/waymark
# and one line in the profile of your shell that puts ~/.local/bin on the PATH.
#
#   bash install-macos.sh [--version X.Y.Z] [--port N] [--source auto|global|china] [--apps DIR] [--no-open] [--no-path]
#                         [--wheel FILE]
#
# --wheel installs a waymark_browser wheel from this Mac instead of the published version.
#
# macOS ships bash 3.2, so: no associative arrays, no ${x,,}, no empty arrays under `set -u`, and ${x} with braces before any
# character outside ASCII, which it takes for a part of the name in some locales (tests/mac_installer.test.ts).
set -euo pipefail

NODE_VERSION=22.24.0
NODE_SHA_arm64=3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b
NODE_SHA_x64=c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741
UV_VERSION=0.14.0
UV_SHA_arm64=facb765f1064d5831935155ff350e181a691aeb57671edac3df03e4fc19c43ee
UV_SHA_x64=278b26679b8213678e50c675d44fe374086ae4451c10503021fba1745af1317f
UV_WHEEL_arm64=4f/b6/53273f03693939d28b735d44d37dadd578187efefab8f91e1b3fdfb5dbfe/uv-0.14.0-py3-none-macosx_11_0_arm64.whl
UV_WHEEL_x64=cc/44/25800c67dc2bfc113b878c51d46efb9de2db785315106197530caa393fdf/uv-0.14.0-py3-none-macosx_10_12_x86_64.whl
PYTHON_VERSION=3.11
PYPI=https://pypi.org/simple
PYPI_CHINA=https://repo.huaweicloud.com/repository/pypi/simple
MACOS_LEAST=13        # LSMinimumSystemVersion of the Electron that Waymark uses
DISK_LEAST_MB=2500
MARK="Written by Waymark's install-macos.sh"

# ---------------------------------------------------------------- what it says
case "${WAYMARK_INSTALL_LANG:-$(defaults read -g AppleLanguages 2>/dev/null | sed -n '2p')}" in
  *zh*) ZH=1 ;;
  *) ZH= ;;
esac
say() { if [ -n "$ZH" ]; then printf '%s\n' "$2"; else printf '%s\n' "$1"; fi; }
stage() { printf '\n'; say "[$1/5] $2" "[$1/5] $3"; }
stop() { printf '\n' >&2; say "Stopped: $2" "已停止：$3" >&2; exit "$1"; }

usage() { sed -n '2,9p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'; }

# ---------------------------------------------------------------- downloads
# Two places hold the same files. The faster one is asked first, the other one when it fails. What is started from here
# (Node.js, uv) is checked against the sums above, so neither place has to be trusted.
choose_source() {
  [ "$SOURCE" = auto ] || return 0
  local path="node/v$NODE_VERSION/SHASUMS256.txt" a b turn
  for turn in 1 2 3 4; do # a Mac that just woke up, or a weak Wi-Fi, needs a moment
    a=$(curl -fsL -o /dev/null -m 10 -w '%{time_total}' "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" 2>/dev/null) || a=99
    b=$(curl -fsL -o /dev/null -m 10 -w '%{time_total}' "https://cdn.npmmirror.com/binaries/$path" 2>/dev/null) || b=99
    if [ "$a" != 99 ] || [ "$b" != 99 ]; then break; fi
    [ "$turn" != 4 ] || stop 3 "no connection to nodejs.org or npmmirror.com. Check the network, then run this again." "连不上 nodejs.org 和 npmmirror.com。请检查网络，再运行一次。"
    say "No connection yet, trying again." "还没连上网络，再试一次。"
    sleep 5
  done
  # bash has no fractions.
  if awk "BEGIN { exit !($b < $a) }"; then SOURCE=china; else SOURCE=global; fi
}

# fetch <file> <sha256> <address> <the same file elsewhere>
fetch() {
  local file=$1 sum=$2 first=$3 second=$4 url
  if [ -f "$file" ] && [ "$(shasum -a 256 "$file" | cut -d ' ' -f 1)" = "$sum" ]; then return 0; fi
  [ "$SOURCE" = china ] && { url=$first; first=$second; second=$url; }
  for url in "$first" "$second"; do
    rm -f "$file"
    if curl -fL --progress-bar --retry 2 --connect-timeout 15 --speed-limit 2000 --speed-time 40 -o "$file" "$url"; then
      [ "$(shasum -a 256 "$file" | cut -d ' ' -f 1)" = "$sum" ] && return 0
      say "This file is not the expected one, so it is not used: $url" "这个文件和预期不一致，不使用：$url" >&2
    fi
  done
  rm -f "$file"
  stop 3 "could not download $(basename "$file"). Run this again; finished parts are kept." "没能下载 $(basename "$file")。请再运行一次，已完成的部分会保留。"
}

# ---------------------------------------------------------------- a Waymark that runs
answers() { curl -fs -m 3 "http://127.0.0.1:$1/health" 2>/dev/null | grep -q '"mcp":"/mcp"'; }
taken() { nc -z -G 1 127.0.0.1 "$1" >/dev/null 2>&1; }

wait_until_closed() {
  while answers "$PORT"; do
    if [ -r /dev/tty ] && [ -t 1 ]; then
      say "Waymark is open. Save your work, quit it with Command+Q, then press Return here." "Waymark 正开着。请先保存工作，按 Command+Q 退出，再回到这里按回车。"
      read -r _ </dev/tty || exit 4
      sleep 2
    else
      stop 4 "Waymark is open at port $PORT. Save your work, quit it, then run this again." "Waymark 正开着（端口 ${PORT}）。请先保存工作并退出，再运行一次。"
    fi
  done
}

choose_port() {
  if [ -z "$PORT" ] && [ -f "$TOOLS/port" ]; then PORT=$(tr -cd 0-9 <"$TOOLS/port"); fi
  if [ -n "$PORT" ]; then return 0; fi
  # Waymark by hand (pipx, pip) uses 9510 as well, and it is the same Waymark: the same folder.
  if answers 9510 && [ -d "$ROOT/app" ]; then PORT=9510; return 0; fi
  for PORT in $(seq 9510 9540); do taken "$PORT" || return 0; done
  stop 3 "ports 9510 to 9540 are all in use; choose one with --port." "9510 到 9540 端口都被占用，请用 --port 指定一个。"
}

# ---------------------------------------------------------------- what is written
write_command() { # the `waymark` command, with the Node.js of this folder and nothing of the person's own
  mkdir -p "$TOOLS/bin"
  cat >"$TOOLS/bin/waymark" <<EOF
#!/bin/bash
# $MARK
export WAYMARK_HOME="\${WAYMARK_HOME:-$ROOT}" WAYMARK_URL="\${WAYMARK_URL:-http://127.0.0.1:$PORT}"
export PATH="$TOOLS/node/bin:$TOOLS/venv/bin:\${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}"
exec "$TOOLS/venv/bin/waymark" "\$@"
EOF
  chmod 755 "$TOOLS/bin/waymark"
  local public="$HOME/.local/bin/waymark"
  mkdir -p "$HOME/.local/bin"
  if [ -e "$public" ] || [ -L "$public" ]; then
    grep -qs "$MARK" "$public" || { say "Kept your own $public. The command of this installation: $TOOLS/bin/waymark" "保留你原有的 ${public}。这次安装的命令在：$TOOLS/bin/waymark"; return 0; }
  fi
  rm -f "$public"
  cp "$TOOLS/bin/waymark" "$public"
}

write_path() { # new Terminal windows find `waymark`, and so do the AI apps that ask the login shell for its PATH
  local shell=${SHELL:-/bin/zsh} profile
  if env -i HOME="$HOME" USER="${USER:-}" "$shell" -lc 'command -v waymark' </dev/null >/dev/null 2>&1; then return 0; fi
  case "$shell" in
    */zsh) profile="$HOME/.zprofile" ;;
    */bash) profile="$HOME/.bash_profile"; if [ ! -e "$profile" ] && [ -e "$HOME/.profile" ]; then profile="$HOME/.profile"; fi ;;
    *) say "To use the command in Terminal, add ~/.local/bin to the PATH of ${shell}." "要在终端里直接用 waymark 命令，请把 ~/.local/bin 加进 ${shell} 的 PATH。"; return 0 ;;
  esac
  printf '\n# %s\nexport PATH="$HOME/.local/bin:$PATH"\n' "$MARK" >>"$profile"
  say "Added ~/.local/bin to the PATH in ${profile}. AI apps that are open now see it after you quit and reopen them." "已在 ${profile} 里把 ~/.local/bin 加进 PATH。正开着的 AI 应用要退出重开才认得。"
}

write_icon() { # <target .icns>, from the drawing of the installed version
  local ico="$ROOT/app/src/app/icon.ico" set size
  [ -f "$ico" ] || ico="$ROOT/app/dist/app/icon.ico"
  [ -f "$ico" ] || return 0
  set="$TEMP_DIR/Waymark.iconset"
  mkdir -p "$set"
  sips -s format png "$ico" --out "$TEMP_DIR/icon.png" >/dev/null 2>&1 || return 0
  for size in 16 32 128 256 512; do
    sips -z $size $size "$TEMP_DIR/icon.png" --out "$set/icon_${size}x${size}.png" >/dev/null 2>&1 || return 0
    sips -z $((size * 2)) $((size * 2)) "$TEMP_DIR/icon.png" --out "$set/icon_${size}x${size}@2x.png" >/dev/null 2>&1 || return 0
  done
  iconutil -c icns "$set" -o "$1" >/dev/null 2>&1 || true
}

choose_app() {
  if [ -z "$APPS" ]; then
    if [ -w /Applications ]; then APPS=/Applications; else APPS="$HOME/Applications"; fi
  fi
  mkdir -p "$APPS"
  APP="$APPS/Waymark.app"
  if [ -e "$APP" ] && ! grep -qs 'com\.guangxiangdebizi\.waymark' "$APP/Contents/Info.plist"; then
    stop 5 "$APP belongs to another program and was not changed. Choose another folder with --apps." "$APP 是别的程序，没有改动。请用 --apps 指定别的文件夹。"
  fi
}

write_app() { # for versions up to 0.43: a small program that starts Waymark. The setup of newer ones puts Waymark itself there.
  local new="$TEMP_DIR/Waymark.app"
  mkdir -p "$new/Contents/MacOS" "$new/Contents/Resources"
  # LSArchitecturePriority: without it, an Apple silicon Mac offers to install Rosetta for a program that is a script.
  cat >"$new/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.guangxiangdebizi.waymark.opener</string>
  <key>CFBundleName</key><string>Waymark</string>
  <key>CFBundleDisplayName</key><string>Waymark</string>
  <key>CFBundleExecutable</key><string>Waymark</string>
  <key>CFBundleIconFile</key><string>Waymark</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$INSTALLED</string>
  <key>CFBundleVersion</key><string>$INSTALLED</string>
  <key>LSMinimumSystemVersion</key><string>$MACOS_LEAST.0</string>
  <key>LSArchitecturePriority</key><array><string>arm64</string><string>x86_64</string></array>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
EOF
  cat >"$new/Contents/MacOS/Waymark" <<EOF
#!/bin/bash
# $MARK
# Opens Waymark, or brings its window to the front when it is open already.
URL="http://127.0.0.1:$PORT"
if curl -fs -m 3 "\$URL/health" 2>/dev/null | grep -q '"mcp":"/mcp"'; then
  curl -fs -m 10 -X POST -H 'Content-Type: application/json' -H 'X-Waymark-Local-Settings: 1' -d '{}' "\$URL/api/window/show" >/dev/null && exit 0
fi
export WAYMARK_START_WINDOW=front
if ! said=\$("$TOOLS/bin/waymark" start --port $PORT --timeout 180 2>&1); then
  osascript -e 'on run argv' -e 'display dialog (item 1 of argv) with title "Waymark" buttons {"OK"} default button 1 with icon caution' -e 'end run' "\$said" >/dev/null 2>&1
  exit 1
fi
EOF
  chmod 755 "$new/Contents/MacOS/Waymark"
  write_icon "$new/Contents/Resources/Waymark.icns"
  rm -rf "$APP"
  mv "$new" "$APP"
  touch "$APP"
}

# ---------------------------------------------------------------- the five steps
python_from() { # <global|china>: where uv gets Python and the pip that belongs to it
  if [ "$1" = china ]; then
    export UV_PYTHON_INSTALL_MIRROR=https://registry.npmmirror.com/-/binary/python-build-standalone UV_DEFAULT_INDEX=$PYPI_CHINA
  else
    unset UV_PYTHON_INSTALL_MIRROR
    export UV_DEFAULT_INDEX=$PYPI
  fi
}

install_waymark() { # from the chosen place, then from the other one: a mirror can get a new version hours later
  local newest have='' wanted index indexes="$PYPI $PYPI_CHINA"
  [ "$SOURCE" = china ] && indexes="$PYPI_CHINA $PYPI"
  if [ -n "$WHEEL" ]; then
    for index in $indexes; do
      "$UV" pip install --python "$TOOLS/venv/bin/python" --reinstall-package waymark-browser --default-index "$index" "$WHEEL" </dev/null && return 0
    done
    stop 3 "could not install $WHEEL." "没能安装 ${WHEEL}。"
  fi
  if [ -n "$VERSION" ]; then
    wanted="waymark-browser==$VERSION"
  else
    newest=$(curl -fsL -m 12 --retry 3 --retry-all-errors --retry-delay 1 https://pypi.org/pypi/waymark-browser/json 2>/dev/null | sed -n 's/.*"info":{.*"version":"\([0-9][0-9.]*\)".*/\1/p' | head -1) || newest=
    [ ! -x "$TOOLS/venv/bin/waymark" ] || have=$("$TOOLS/venv/bin/waymark" --version 2>/dev/null | awk '{ print $NF }') || have=
    # In the first minutes after a release its number is known before the file is everywhere. Then the newest one that can be
    # had is installed, but never one older than what is here.
    wanted="${newest:+waymark-browser==$newest} waymark-browser${have:+>=$have}"
  fi
  local one
  for one in $wanted; do
    for index in $indexes; do
      say "Installing $one from $index" "从 $index 安装 $one"
      "$UV" pip install --python "$TOOLS/venv/bin/python" --upgrade --default-index "$index" "$one" </dev/null && return 0
      say "It is not there yet or did not arrive; trying another place." "这里还没有这个版本，或没下载成功，换一个下载源再试。"
    done
  done
  stop 3 "could not install Waymark. Check the network, then run this again." "没能安装 Waymark。请检查网络，再运行一次。"
}

main() {
  VERSION= PORT= SOURCE=${WAYMARK_INSTALL_SOURCE:-auto} APPS= OPEN=1 SHELL_PATH=1 WHEEL=
  while [ $# -gt 0 ]; do
    case "$1" in
      --version | --port | --source | --apps | --wheel)
        [ $# -ge 2 ] || { usage >&2; exit 2; }
        case "$1" in --version) VERSION=${2#v} ;; --port) PORT=$2 ;; --source) SOURCE=$2 ;; --apps) APPS=$2 ;; --wheel) WHEEL=$(cd "$(dirname "$2")" && pwd)/$(basename "$2") ;; esac
        shift 2 ;;
      --no-open) OPEN=; shift ;;
      --no-path) SHELL_PATH=; shift ;;
      -h | --help) usage; exit 0 ;;
      *) usage >&2; exit 2 ;;
    esac
  done
  case "$SOURCE" in auto | global | china) ;; *) usage >&2; exit 2 ;; esac
  case "$PORT" in *[!0-9]*) usage >&2; exit 2 ;; esac

  ROOT=${WAYMARK_HOME:-$HOME/.waymark}
  TOOLS="$ROOT/tools"
  [ "$(uname -s)" = Darwin ] || stop 2 "this installs Waymark on a Mac." "这个脚本只用于 Mac。"
  [ "$(id -u)" != 0 ] || stop 2 "run it without sudo, as the person who will use Waymark." "请不要加 sudo，用平时使用这台电脑的账号运行。"
  local system arch free
  system=$(sw_vers -productVersion)
  [ "${system%%.*}" -ge "$MACOS_LEAST" ] || stop 2 "Waymark needs macOS $MACOS_LEAST or newer; this Mac has $system." "Waymark 需要 macOS $MACOS_LEAST 或更新版本，这台是 ${system}。"
  # Not uname -m: a Terminal that runs under Rosetta says x86_64 on Apple silicon.
  if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then arch=arm64; else arch=x64; fi
  free=$(df -m "$HOME" | awk 'NR == 2 { print $4 }')
  [ "$free" -ge "$DISK_LEAST_MB" ] || stop 2 "about $DISK_LEAST_MB MB of free space are needed; there are $free MB." "大约需要 $DISK_LEAST_MB MB 空间，现在只剩 $free MB。"

  mkdir -p "$TOOLS"
  TEMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/waymark-install.XXXXXX")
  trap 'rm -rf "$TEMP_DIR"' EXIT
  choose_app
  choose_port
  wait_until_closed
  cd "$TOOLS"
  say "Waymark for this Mac (macOS $system, $arch). A few minutes, no password needed." "给这台 Mac 安装 Waymark（macOS ${system}，${arch}）。需要几分钟，不用输密码。"

  stage 1 "Getting the parts Waymark needs" "下载 Waymark 需要的组件"
  choose_source
  local node="node-v$NODE_VERSION-darwin-$arch" node_sum uv_sum uv_wheel
  if [ "$arch" = arm64 ]; then node_sum=$NODE_SHA_arm64 uv_sum=$UV_SHA_arm64 uv_wheel=$UV_WHEEL_arm64; else node_sum=$NODE_SHA_x64 uv_sum=$UV_SHA_x64 uv_wheel=$UV_WHEEL_x64; fi
  if [ ! -x "$TOOLS/$node/bin/node" ]; then
    fetch "$TOOLS/$node.tar.gz" "$node_sum" "https://nodejs.org/dist/v$NODE_VERSION/$node.tar.gz" "https://cdn.npmmirror.com/binaries/node/v$NODE_VERSION/$node.tar.gz"
    tar -xzf "$TOOLS/$node.tar.gz" -C "$TEMP_DIR"
    rm -rf "${TOOLS:?}/$node"
    mv "$TEMP_DIR/$node" "$TOOLS/$node"
    rm -f "$TOOLS/$node.tar.gz"
  fi
  ln -sfn "$node" "$TOOLS/node"
  UV="$TOOLS/uv-$UV_VERSION"
  if [ ! -x "$UV" ]; then
    fetch "$TOOLS/uv.whl" "$uv_sum" "https://files.pythonhosted.org/packages/$uv_wheel" "https://repo.huaweicloud.com/repository/pypi/packages/$uv_wheel"
    unzip -q -o -j "$TOOLS/uv.whl" "uv-$UV_VERSION.data/scripts/uv" -d "$TEMP_DIR"
    chmod 755 "$TEMP_DIR/uv"
    mv "$TEMP_DIR/uv" "$UV"
    rm -f "$TOOLS/uv.whl"
  fi

  stage 2 "Python" "准备 Python"
  export UV_PYTHON_INSTALL_DIR="$TOOLS/python" UV_CACHE_DIR="$TEMP_DIR/uv-cache" UV_NO_CONFIG=1 UV_LINK_MODE=copy UV_HTTP_TIMEOUT=30
  unset VIRTUAL_ENV PYTHONHOME PYTHONPATH WAYMARK_APP_DIR 2>/dev/null || true
  # uv polishes Python's library with install_name_tool and does without it. On a Mac without Xcode that name is a stub of the
  # system, which opens a window that offers the developer tools.
  mkdir -p "$TEMP_DIR/quiet"
  printf '#!/bin/sh\nexit 0\n' >"$TEMP_DIR/quiet/install_name_tool"
  chmod 755 "$TEMP_DIR/quiet/install_name_tool"
  export PATH="$TEMP_DIR/quiet:$PATH"
  python_from "$SOURCE"
  if [ ! -x "$TOOLS/venv/bin/python" ] || ! "$TOOLS/venv/bin/python" -c 'import sys' 2>/dev/null; then
    rm -rf "$TOOLS/venv"
    "$UV" venv --seed --managed-python --python "$PYTHON_VERSION" "$TOOLS/venv" </dev/null || {
      if [ "$SOURCE" = china ]; then python_from global; else python_from china; fi
      "$UV" venv --seed --managed-python --python "$PYTHON_VERSION" "$TOOLS/venv" </dev/null
    } || stop 3 "could not get Python. Check the network, then run this again." "没能下载 Python。请检查网络，再运行一次。"
  fi

  stage 3 "Waymark itself" "安装 Waymark"
  install_waymark
  INSTALLED=$("$TOOLS/venv/bin/waymark" --version | awk '{ print $NF }')

  stage 4 "Building it on this Mac (the longest step)" "在这台 Mac 上构建（最久的一步）"
  if [ "$SOURCE" = china ]; then
    export npm_config_registry=https://registry.npmmirror.com ELECTRON_MIRROR=https://mirrors.huaweicloud.com/electron/
  fi
  # Only the Node.js of this folder: an old one of the person's own is a frequent cause of a failed setup.
  export WAYMARK_HOME="$ROOT" PATH="$TOOLS/node/bin:$TOOLS/venv/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  local with_app=
  case "$(waymark setup --help)" in *--applications*) with_app=1 ;; esac
  waymark setup ${with_app:+--applications "$APPS" --port "$PORT"} </dev/null || stop 3 "the build did not finish; the reason is above. Run this again." "构建没有完成，原因见上面几行。请再运行一次。"

  stage 5 "The icon in Applications" "在「应用程序」里放上图标"
  printf '%s\n' "$PORT" >"$TOOLS/port"
  write_command
  [ -z "$SHELL_PATH" ] || write_path
  [ -n "$with_app" ] || write_app

  printf '\n'
  say "Waymark $INSTALLED is installed: $APP" "Waymark $INSTALLED 装好了：$APP"
  say "Address for AI apps: http://127.0.0.1:$PORT/mcp" "给 AI 应用用的地址：http://127.0.0.1:$PORT/mcp"
  if [ -n "$OPEN" ]; then
    say "Opening it now. Next time: Applications → Waymark." "正在打开。以后从「应用程序」里点 Waymark。"
    open "$APP"
  fi
}

main "$@"
