#!/usr/bin/env bash
# Installs the VibMngr runner for the current user and joins it to a server, in one command:
#   curl -fsSL https://<server>/install-runner.sh | bash -s -- --join CODE
# Safe to run again: it updates the files, keeps the token it already has and restarts the service. Only when VibMngr
# refuses that token does it use the code to join again.
#
# Options: --join CODE (or the VIBMNGR_JOIN_CODE setting)   --server URL (or VIBMNGR_SERVER)
#     A computer that has not joined yet needs the code.
#   --home DIR (the runner's folder)   --name NAME (how this machine is shown)
#     Left out: the folder and name in the service file of the runner that is already here, if that folder holds a token;
#     otherwise ~/.local/share/vibmngr-runner and this computer's name. A folder you give always wins.
#     A service file that does not lead to the earlier runner is said, as this then adds a new computer.
#   --source DIR (a VibMngr folder to install from instead of downloading)   --dry-run (say what would happen, change nothing)
#   --node PATH --git PATH --curl PATH --tar PATH --systemctl PATH --loginctl PATH --unit-dir DIR (stand-ins for tools and folders)
# The join code and the token are never printed and never written to a log or to the service file.
set -u
umask 077

say() { printf '%s\n' "$*"; }
fail() { # fail "what happened" "what to do"
  printf 'Could not finish: %s\n' "$1" >&2
  [ -n "${2:-}" ] && printf 'What to do: %s\n' "$2" >&2
  exit 1
}

usage() { # The help lives here, not in the file's comments, so it also works when the script is piped to bash.
  cat <<'HELPEOF'
Installs the VibMngr runner for the current user and joins it to a server, in one command:
  curl -fsSL https://<server>/install-runner.sh | bash -s -- --join CODE
Safe to run again: it updates the files, keeps the token it already has and restarts the service. Only when VibMngr
refuses that token does it use the code to join again.

Options: --join CODE (or the VIBMNGR_JOIN_CODE setting)   --server URL (or VIBMNGR_SERVER)
    A computer that has not joined yet needs the code.
  --home DIR (the runner's folder)   --name NAME (how this machine is shown)
    Left out: the folder and name of the runner that is already on this computer, as its service file has them;
    on a computer without one, ~/.local/share/vibmngr-runner and the computer's name. A folder you give always wins.
    If that file does not lead to the earlier runner, the installer says that this adds a new computer.
  --source DIR (a VibMngr folder to install from instead of downloading)   --dry-run (say what would happen, change nothing)
  --node PATH --git PATH --curl PATH --tar PATH --systemctl PATH --loginctl PATH --unit-dir DIR (stand-ins for tools and folders)
The join code and the token are never printed and never written to a log or to the service file.
HELPEOF
}

JOIN="${VIBMNGR_JOIN_CODE:-}"; SERVER="${VIBMNGR_SERVER:-}"; HOME_DIR="${VIBMNGR_RUNNER_HOME:-}"; NAME=""; SOURCE=""; DRY=0
NODE="${VIBMNGR_NODE:-node}"; GIT="${VIBMNGR_GIT:-git}"; CURL="${VIBMNGR_CURL:-curl}"; TAR="${VIBMNGR_TAR:-tar}"
SYSTEMCTL="${VIBMNGR_SYSTEMCTL:-systemctl}"; LOGINCTL="${VIBMNGR_LOGINCTL:-loginctl}"; UNIT_DIR="${VIBMNGR_UNIT_DIR:-}"

need_value() { [ "$2" -ge 2 ] || fail "$1 needs a value after it." "Write it like this: $1 VALUE"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --join=*) JOIN="${1#*=}"; shift ;;       --server=*) SERVER="${1#*=}"; shift ;;   --home=*) HOME_DIR="${1#*=}"; shift ;;
    --name=*) NAME="${1#*=}"; shift ;;       --source=*) SOURCE="${1#*=}"; shift ;;   --node=*) NODE="${1#*=}"; shift ;;
    --git=*) GIT="${1#*=}"; shift ;;         --curl=*) CURL="${1#*=}"; shift ;;       --tar=*) TAR="${1#*=}"; shift ;;
    --systemctl=*) SYSTEMCTL="${1#*=}"; shift ;; --loginctl=*) LOGINCTL="${1#*=}"; shift ;; --unit-dir=*) UNIT_DIR="${1#*=}"; shift ;;
    --join) need_value "$1" $#; JOIN="$2"; shift 2 ;;     --server) need_value "$1" $#; SERVER="$2"; shift 2 ;;
    --home) need_value "$1" $#; HOME_DIR="$2"; shift 2 ;; --name) need_value "$1" $#; NAME="$2"; shift 2 ;;
    --source) need_value "$1" $#; SOURCE="$2"; shift 2 ;; --node) need_value "$1" $#; NODE="$2"; shift 2 ;;
    --git) need_value "$1" $#; GIT="$2"; shift 2 ;;       --curl) need_value "$1" $#; CURL="$2"; shift 2 ;;
    --tar) need_value "$1" $#; TAR="$2"; shift 2 ;;       --systemctl) need_value "$1" $#; SYSTEMCTL="$2"; shift 2 ;;
    --unit-dir) need_value "$1" $#; UNIT_DIR="$2"; shift 2 ;; --loginctl) need_value "$1" $#; LOGINCTL="$2"; shift 2 ;;
    --dry-run|-n) DRY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) OPTION="\"$1\""; case "$1" in *@*) OPTION="that holds the address you gave" ;; esac # It may hold a password.
       fail "I do not know the option $OPTION." "Use the line from \"Add a machine\" in VibMngr as it is. It has only --join and --server." ;;
  esac
done

# Forgive input: stray spaces, quotes, a missing https://, a slash at the end.
trim() { local v="$1"; v="${v#"${v%%[![:space:]]*}"}"; v="${v%"${v##*[![:space:]]}"}"; v="${v#[\"\']}"; v="${v%[\"\']}"; printf '%s' "$v"; }
JOIN="$(trim "$JOIN")"; SERVER="$(trim "$SERVER")"
[ -n "$SERVER" ] || fail "I do not know where VibMngr is." "Add --server with the address you open VibMngr at, for example --server https://vibmngr.example.com"
# One slash, or none, after http: would get https:// put in front of it and be taken for the name of a computer.
case "$SERVER" in
  [Hh][Tt][Tt][Pp]://*|[Hh][Tt][Tt][Pp][Ss]://*) ;;
  [Hh][Tt][Tt][Pp]:*|[Hh][Tt][Tt][Pp][Ss]:*) fail "The address of VibMngr needs two slashes after \"http:\" or \"https:\"." "Copy the address you open VibMngr at from your browser, and run this again." ;;
esac
case "$SERVER" in *://*) ;; *) SERVER="https://$SERVER" ;; esac
# A sign-in in the address cannot be used, and the lines below would show it: stop here, without repeating the address.
fail_sign_in() { fail "The address of VibMngr has a sign-in in it (a name or password before the \"@\"), and that cannot be used here." "Take that part out, so that the address starts with http:// or https:// and goes straight on to the name of the computer, then run this again."; }
AUTHORITY="${SERVER#*://}"; AUTHORITY="${AUTHORITY%%/*}"
case "$AUTHORITY" in *@*) fail_sign_in ;; esac
# A password with a "/" in it puts the "@" further on. What stands before that "/" then has no readable port number
# (the colons of an [IPv6] address are not the port's).
case "$SERVER" in
  *@*) case "${AUTHORITY#\[*\]}" in *:*[!0-9]*) fail_sign_in ;; esac ;;
esac
SERVER="${SERVER%/}"
# The address as it may be shown. One with an "@" anywhere is never repeated, as it may hold part of a password: every
# message uses these, and only the service file, the download and the runner get the real one.
SHOWN="$SERVER"; QUOTED="\"$SERVER\""; BY_HAND="$SERVER"
case "$SERVER" in *@*) SHOWN="the address you gave"; QUOTED="$SHOWN"; BY_HAND="ADDRESS" ;; esac
case "$SERVER" in http://*|https://*) ;; *) fail "The address ${QUOTED#the address } does not start with http:// or https://." "Use the address you open VibMngr at in your browser." ;; esac

# Plain http is only for this machine or a private network.
HOSTPART="${SERVER#*://}"; HOSTPART="${HOSTPART%%/*}"
case "$HOSTPART" in \[*\]*) HOSTONLY="${HOSTPART%%\]*}"; HOSTONLY="${HOSTONLY#\[}" ;; *) HOSTONLY="${HOSTPART%%:*}" ;; esac
HOSTONLY="$(printf '%s' "$HOSTONLY" | tr 'A-Z' 'a-z')"
is_private_host() {
  case "$1" in
    localhost|*.localhost|::1) return 0 ;;
    fc[0-9a-f][0-9a-f]:*|fd[0-9a-f][0-9a-f]:*|fe80:*) return 0 ;;
  esac
  # The number patterns count only for a real a.b.c.d address, never for a name such as 10.0.0.1.example.com.
  [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  case "$1" in
    127.*|10.*|192.168.*|169.254.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*) return 0 ;;
  esac
  return 1
}
case "$SERVER" in
  http://*) is_private_host "$HOSTONLY" || fail "$QUOTED is a public address that does not use https. Your token would travel in the open." "Use the https:// address of VibMngr. Plain http is only for this machine or a private network." ;;
esac

[ "$(id -u)" != "0" ] || [ -n "${VIBMNGR_ALLOW_ROOT:-}" ] || fail "This was started as the administrator (root). The runner should run as your own user." "Run the same line again as the user that should run the loops, without sudo."
[ -n "${HOME:-}" ] || fail "I cannot tell which folder is your home." "Run it as your own user, in a normal terminal."
[ -n "$UNIT_DIR" ] || UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT="$UNIT_DIR/vibmngr-runner.service"

# No folder given: update the runner that is already here, wherever it is. Its service file is only read as text,
# never sourced or evaluated, and only the start line in the form this script writes (further down) counts.
# A service file that leads to no runner is said (NOT_FOUND_SAID), unless the default folder already holds a token.
unit_unescape() { local v="$1"; v="${v//\$\$/\$}"; v="${v//\\\\/\\}"; printf '%s' "$v"; }
FOUND=0
find_existing() {
  local line="" start="" count=0 dir name
  local form='^ExecStart="[^"]*" "[^"]*/runner/index\.ts" --server "[^"]*" --home "([^"]*)" --name "([^"]*)"$'
  local doubled='^([^\\$]|\\\\|\$\$)*$' # Every $ and \ comes in a pair, as unit_escape writes them.
  [ -f "$UNIT" ] && [ -r "$UNIT" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ExecStart=*) start="$line"; count=$((count + 1)) ;; esac
  done < "$UNIT"
  [ "$count" = 1 ] && [[ "$start" =~ $form ]] || return 0
  dir="${BASH_REMATCH[1]}"; name="${BASH_REMATCH[2]}"
  [[ "$dir" =~ $doubled ]] && [[ "$name" =~ $doubled ]] || return 0
  dir="$(unit_unescape "$dir")"
  [ -n "$dir" ] || return 0
  case "$dir" in /*) ;; *) dir="$HOME/$dir" ;; esac # The service starts in the home folder.
  [ -f "$dir/token" ] && [ -s "$dir/token" ] || return 0
  HOME_DIR="$dir"; FOUND=1
  [ -n "$NAME" ] || NAME="$(unit_unescape "$name")"
}
GIVEN_HOME="$HOME_DIR"; NOT_FOUND=0
[ -n "$HOME_DIR" ] || find_existing
[ -n "$HOME_DIR" ] || HOME_DIR="$HOME/.local/share/vibmngr-runner"
[ -n "$GIVEN_HOME" ] || [ "$FOUND" = 1 ] || [ ! -e "$UNIT" ] || [ -s "$HOME_DIR/token" ] || NOT_FOUND=1
[ -n "$NAME" ] || NAME="$( (hostname) 2>/dev/null || echo this-machine)"
case "$HOME_DIR$SERVER$NAME" in *$'\n'*|*'"'*|*'%'*) fail "The folder, address or name has a character I cannot put in a service file (a quote, a percent sign or a line break)." "Use plain letters, numbers, dots and dashes." ;; esac

# Tools.
have() { command -v "$1" >/dev/null 2>&1; }
have "$NODE" || fail "Node is not installed (version 24 or newer is needed)." "Install Node 24 from https://nodejs.org or with your package manager, then run the same line again."
NODEV="$("$NODE" --version 2>/dev/null | head -n1)"; NODEMAJOR="${NODEV#v}"; NODEMAJOR="${NODEMAJOR%%.*}"
case "$NODEMAJOR" in ''|*[!0-9]*) fail "I could not read the Node version (\"$NODEV\")." "Check that \"$NODE --version\" works, then run the same line again." ;; esac
[ "$NODEMAJOR" -ge 24 ] || fail "Node $NODEV is too old. Version 24 or newer is needed." "Install Node 24 from https://nodejs.org, then run the same line again."
have "$GIT" || fail "Git is not installed. The runner needs it to work on your projects." "Install git with your package manager, then run the same line again."
NODE_PATH_FULL="$(command -v "$NODE")"
if [ -z "$SOURCE" ]; then
  have "$CURL" || fail "Curl is not installed, so I cannot download the runner." "Install curl with your package manager, then run the same line again."
  have "$TAR" || fail "Tar is not installed, so I cannot unpack the runner." "Install tar with your package manager, then run the same line again."
else
  [ -f "$SOURCE/runner/index.ts" ] || fail "The folder \"$SOURCE\" does not hold the runner." "Point --source at a VibMngr folder, or leave it out to download the runner."
fi

APP="$HOME_DIR/app"; TOKEN="$HOME_DIR/token"
JOINED=0; [ -s "$TOKEN" ] && JOINED=1
[ "$JOINED" = 1 ] || [ -n "$JOIN" ] || fail "There is no join code." "Open \"Add a machine\" in VibMngr and copy the whole line again. The code works once and lasts 10 minutes."
# The paths that go into the service file (and the folder the runner is copied from) get the same check, before anything is written.
case "$NODE_PATH_FULL$APP$SOURCE" in *$'\n'*|*'"'*|*'%'*) fail "The path to Node or to the runner folder has a character I cannot put in a service file (a quote, a percent sign or a line break)." "Use a Node and a folder whose paths have only plain letters, numbers, dots and dashes." ;; esac

# Sentences the plan and the real run both say, so the preview cannot drift from what happens.
LINGER_ON_SAID="The runner keeps running after you log out."
NO_MANAGER_SAID="This machine has no service manager I know, so the runner is not started."
found_line() { printf 'Found the runner that is already on this computer, in %s. This updates it.' "$HOME_DIR"; }
NOT_FOUND_SAID="There is a service file of an earlier runner on this computer, but it does not lead to that runner. This adds the computer as a new one. To update the earlier runner instead, stop now and run the line again with --home and its folder."
STOP_OLD_SAID="If the runner is running now, stop it first: it still runs the older version."
# A line the owner pastes into a shell: each value is quoted (%q), so nothing in a folder name is expanded or run.
by_hand_line() { printf 'Start it by hand with: %q %q --server %q --home %q' "$NODE_PATH_FULL" "$APP/runner/index.ts" "$BY_HAND" "$HOME_DIR"; }
say_by_hand() { # say_by_hand "indent"
  say "$1$(by_hand_line)"
  [ "$BY_HAND" = "$SERVER" ] || say "$1Put the address you gave in place of ADDRESS."
}
linger_manual_line() { printf 'The runner will stop when you log out. To keep it running, run this once: loginctl enable-linger %s' "$1"; }

if [ "$DRY" = 1 ]; then
  say "Dry run: nothing will be changed and nothing will be downloaded."
  say "  Node $NODEV and git are here."
  [ "$FOUND" = 0 ] || say "  $(found_line)"
  [ "$NOT_FOUND" = 0 ] || say "  $NOT_FOUND_SAID"
  say "  Runner folder: $HOME_DIR"
  if [ -n "$SOURCE" ]; then say "  Install the runner from: $SOURCE"; else say "  Download the runner from: $SHOWN/runner-package.tgz"; fi
  if [ "$JOINED" = 1 ]; then say "  This machine has joined already: the join code is used only if VibMngr refuses the key it has."; else say "  Join $SHOWN once as \"$NAME\" with the code you gave (it is not shown)."; fi
  say "  Keep the token file private (owner only)."
  if have "$SYSTEMCTL"; then
    say "  Write the service: $UNIT, then start it."
    DRY_WHO="${USER:-$(id -un 2>/dev/null)}"; DRY_LINGER=""
    if have "$LOGINCTL"; then DRY_LINGER="$("$LOGINCTL" show-user "$DRY_WHO" -p Linger 2>/dev/null)"; fi # Reading only: nothing is changed here.
    case "$DRY_LINGER" in
      Linger=yes) say "  $LINGER_ON_SAID" ;;
      Linger=no) say "  Turn on keeping the runner running after you log out (it is off now)." ;;
      *) say "  $(linger_manual_line "$DRY_WHO")" ;;
    esac
  else
    say "  Write the service: $UNIT, but do not start it. $NO_MANAGER_SAID"
    [ "$JOINED" = 0 ] || say "  $STOP_OLD_SAID"
    say_by_hand "  "
  fi
  exit 0
fi

[ "$FOUND" = 0 ] || say "$(found_line)"
[ "$NOT_FOUND" = 0 ] || say "$NOT_FOUND_SAID"

# Install (a new copy next to the old one, then swapped in, so a stopped download leaves the old one working).
mkdir -p "$HOME_DIR" || fail "I could not make the folder $HOME_DIR." "Check that you may write there, or choose another with --home."
chmod 700 "$HOME_DIR" 2>/dev/null
STAGE="$(mktemp -d "$HOME_DIR/.install.XXXXXX")" || fail "I could not make a working folder inside $HOME_DIR." "Check that the disk is not full and that you may write there."
# A token set aside to join again goes back if the join does not finish, however this script ends.
ASIDE=""
tidy() { [ -z "$ASIDE" ] || mv -f "$ASIDE" "$TOKEN"; rm -rf "$STAGE"; }
trap tidy EXIT
if [ -n "$SOURCE" ]; then
  mkdir -p "$STAGE/new" && cp -R "$SOURCE/runner" "$SOURCE/shared" "$SOURCE/package.json" "$STAGE/new/" 2>/dev/null \
    || fail "I could not copy the runner from $SOURCE." "Check that the folder is whole (runner, shared and package.json) and that the disk is not full."
else
  # An https server may never send us on to plain http (a redirect could otherwise get around the rule above).
  case "$SERVER" in https://*) PROTOS='=https' ;; *) PROTOS='=http,https' ;; esac
  "$CURL" -fsSL --proto "$PROTOS" --proto-redir "$PROTOS" -o "$STAGE/pkg.tgz" "$SERVER/runner-package.tgz" \
    || fail "I could not download the runner from $SHOWN." "Check that the address is right and that this machine can reach it, then run the same line again."
  mkdir -p "$STAGE/new" && "$TAR" -xzf "$STAGE/pkg.tgz" -C "$STAGE/new" \
    || fail "The runner download could not be unpacked." "Run the same line again. If it keeps failing, ask whoever runs VibMngr."
  [ -f "$STAGE/new/runner/index.ts" ] || fail "The download did not hold the runner." "Run the same line again. If it keeps failing, ask whoever runs VibMngr."
fi
rm -rf "$APP.old"; [ -e "$APP" ] && mv "$APP" "$APP.old"
mv "$STAGE/new" "$APP" || fail "I could not put the runner in place in $HOME_DIR." "Check that you may write there, then run the same line again."
rm -rf "$APP.old"
say "Installed the runner in $HOME_DIR."

# A token that VibMngr refuses is no use: ask, with the new files, without the code. Only a clear refusal (exit code 3)
# counts. When nobody can tell (no answer, another error), the token stays.
REFUSED=0
if [ "$JOINED" = 1 ]; then
  ( unset VIBMNGR_JOIN_CODE; "$NODE" "$APP/runner/index.ts" --check-key --server "$SERVER" --home "$HOME_DIR" --token-file "$TOKEN" ) >/dev/null 2>&1
  [ $? != 3 ] || REFUSED=1
fi

# Join once. A machine that has a token keeps it, and the code stays unused, unless VibMngr refuses that token.
if [ "$JOINED" = 1 ] && [ "$REFUSED" = 0 ]; then
  say "This machine has joined already. Keeping its token."
else
  if [ "$REFUSED" = 1 ]; then
    [ -n "$JOIN" ] || fail "VibMngr does not accept the key this computer has, and there is no join code to join again." "Make a new line with \"Add a machine\" in VibMngr and run it on this computer."
    mv -f "$TOKEN" "$TOKEN.old" || fail "I could not set the old key aside." "Check that you may write in $HOME_DIR, then run the same line again."
    ASIDE="$TOKEN.old"
  fi
  # The code goes in the environment, not the arguments, so the process list never shows it.
  OUT="$(VIBMNGR_JOIN_CODE="$JOIN" "$NODE" "$APP/runner/index.ts" --server "$SERVER" --home "$HOME_DIR" --name "$NAME" 2>&1)"; STATUS=$?
  if [ "$STATUS" -ne 0 ]; then
    SAFE="${OUT//"$JOIN"/[code]}"
    if [ "$SHOWN" != "$SERVER" ]; then # The runner may have named the address: whole, changed, or without what is before the "@".
      SAFE="${SAFE//"$SERVER"/$SHOWN}"
      [ -z "${SERVER##*@}" ] || SAFE="${SAFE//"${SERVER%%://*}://${SERVER##*@}"/$SHOWN}"
      SAFE="$(printf '%s' "$SAFE" | sed "s/[^[:space:]]*@[^[:space:]]*/$SHOWN/g")"
    fi
    printf 'Could not finish: VibMngr did not accept this machine.\n' >&2
    printf 'What to do: Make a new line with "Add a machine" (a code works once and lasts 10 minutes) and run it again. If it fails again, check that this machine can reach %s.\n' "$SHOWN" >&2
    printf 'Technical detail: %s\n' "$(printf '%s' "$SAFE" | head -n 3)" >&2
    exit 1
  fi
  [ -s "$TOKEN" ] || fail "VibMngr answered, but no token was saved." "Make a new line with \"Add a machine\" and run it again."
  say "Joined $SHOWN as \"$NAME\"."
  if [ "$REFUSED" = 1 ]; then
    rm -f "$ASIDE"; ASIDE=""
    say "VibMngr did not accept the key this computer had, so it joined again."
  fi
fi
chmod 600 "$TOKEN" || fail "I could not make the token private." "Run: chmod 600 $(printf '%q' "$TOKEN")"

# The service: no code and no token in it, the runner reads its own token file.
mkdir -p "$UNIT_DIR" || fail "I could not make the folder $UNIT_DIR." "Check that you may write there."
# systemd expands $ and \ inside a command line: write each doubled so the value arrives as it is.
unit_escape() { local v="$1"; v="${v//\\/\\\\}"; v="${v//\$/\$\$}"; printf '%s' "$v"; }
U_NODE="$(unit_escape "$NODE_PATH_FULL")"; U_APP="$(unit_escape "$APP")"; U_SERVER="$(unit_escape "$SERVER")"
U_HOME="$(unit_escape "$HOME_DIR")"; U_NAME="$(unit_escape "$NAME")"
cat > "$UNIT.tmp" <<UNITEOF
[Unit]
Description=VibMngr runner
After=network-online.target
Wants=network-online.target

[Service]
ExecStart="$U_NODE" "$U_APP/runner/index.ts" --server "$U_SERVER" --home "$U_HOME" --name "$U_NAME"
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
UNITEOF
mv "$UNIT.tmp" "$UNIT" || fail "I could not write the service file $UNIT." "Check that you may write there."
# Without "linger" the user's services stop when the user logs out.
keep_after_logout() {
  local who="${USER:-$(id -un 2>/dev/null)}" state=""
  if have "$LOGINCTL"; then
    state="$("$LOGINCTL" show-user "$who" -p Linger 2>/dev/null)"
    if [ "$state" = "Linger=yes" ]; then say "$LINGER_ON_SAID"; return 0; fi
    if "$LOGINCTL" enable-linger "$who" >/dev/null 2>&1; then say "I turned on keeping the runner running after you log out."; return 0; fi
  fi
  say "$(linger_manual_line "$who")"
}
if have "$SYSTEMCTL"; then
  if "$SYSTEMCTL" --user daemon-reload && "$SYSTEMCTL" --user enable vibmngr-runner.service && "$SYSTEMCTL" --user restart vibmngr-runner.service; then
    say "The runner is running and starts again after a restart of your session."
    keep_after_logout
  else
    fail "The service is written but would not start." "Run: systemctl --user status vibmngr-runner.service  (it says why). Then run the same line again."
  fi
else
  say "$NO_MANAGER_SAID"
  [ "$JOINED" = 0 ] || say "$STOP_OLD_SAID"
  say_by_hand ""
fi
say "Done. The machine shows up under \"Where the loops run\"."
