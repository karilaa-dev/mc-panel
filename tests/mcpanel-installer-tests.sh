#!/usr/bin/env bash

set -Eeuo pipefail

test_root="$(mktemp -d)"
test_script_dir="$(dirname -- "${BASH_SOURCE[0]}")"
test_repo_root="$(realpath -e -- "$test_script_dir/..")"
export MCPANEL_RELEASE_BASE_URL="file://$test_root/releases"
export MCPANEL_SOURCE_ONLY=1
# shellcheck disable=SC1091
source "$test_repo_root/mcpanel.sh"

# This suite exercises the sudo path with intercepted system operations.
# Direct root execution is covered separately by mcpanel-root-tests.sh.
is_root() { return 1; }

test_command_path="$test_root/global-bin/mcpanel"
system_manager_command_path() { printf '%s\n' "$test_command_path"; }

cleanup() {
  rm -rf -- "$test_root"
}
trap cleanup EXIT

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

assert_equal() {
  local expected="$1" actual="$2" label="$3"
  [[ "$actual" == "$expected" ]] || fail "$label: expected '$expected', got '$actual'"
}

assert_fails() {
  local label="$1"
  shift
  if ("$@" >/dev/null 2>&1); then fail "$label: command unexpectedly succeeded"; fi
}

write_artifact() {
  local artifact_dir="$1" release="$2" commit="$3" rid="$4"
  mkdir -p -- "$artifact_dir/wwwroot"
  printf '#!/usr/bin/env bash\nexit 0\n' > "$artifact_dir/McPanel.Api"
  chmod 0755 "$artifact_dir/McPanel.Api"
  printf '<!doctype html>\n' > "$artifact_dir/wwwroot/index.html"
  {
    printf 'schema=1\n'
    printf 'release=%s\n' "$release"
    printf 'commit=%s\n' "$commit"
    printf 'rid=%s\n' "$rid"
  } > "$artifact_dir/$RELEASE_METADATA_NAME"
}

create_fixture_release() {
  local release="$1" commit="$2" release_dir
  local installer rid artifact archive
  release_dir="$test_root/releases/$release"
  installer="$release_dir/mcpanel-$commit.sh"
  mkdir -p -- "$release_dir"
  # shellcheck disable=SC2016
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" > "${MCPANEL_HANDOFF_LOG:-/dev/null}"\n' > "$installer"
  chmod 0755 "$installer"
  for rid in linux-x64 linux-arm64; do
    artifact="$test_root/artifact-$release-$rid"
    archive="$release_dir/mcpanel-$commit-$rid.tar.gz"
    write_artifact "$artifact" "$release" "$commit" "$rid"
    tar --create --gzip --file "$archive" --directory "$artifact" .
  done
  {
    printf 'schema=1\n'
    printf 'commit=%s\n' "$commit"
    printf 'script_sha256=%s\n' "$(sha256sum --binary -- "$installer" | awk '{print $1}')"
    printf 'linux_x64_sha256=%s\n' "$(sha256sum --binary -- "$release_dir/mcpanel-$commit-linux-x64.tar.gz" | awk '{print $1}')"
    printf 'linux_arm64_sha256=%s\n' "$(sha256sum --binary -- "$release_dir/mcpanel-$commit-linux-arm64.tar.gz" | awk '{print $1}')"
  } > "$release_dir/$RELEASE_MANIFEST_NAME"
}

test_option_parsing() {
  run_remote_system_command() { printf 'remote|%s\n' "$*"; }
  build_for_system_command() { printf 'local|%s\n' "$*"; }

  assert_equal \
    "remote|install main /opt/mcpanel /etc/mcpanel /var/lib/mcpanel mcpanel 0.0.0.0 6050" \
    "$(command_install)" \
    "install defaults"
  assert_equal \
    "remote|update main /opt/mcpanel /etc/mcpanel /var/lib/mcpanel mcpanel" \
    "$(command_update)" \
    "update defaults"
  assert_equal \
    "remote|update v1.2.3 /srv/mcpanel /etc/mcpanel /var/lib/mcpanel mcpanel" \
    "$(command_update --release v1.2.3 --install-dir /srv/mcpanel)" \
    "update release selection"
  assert_equal \
    "local|update /opt/mcpanel /etc/mcpanel /var/lib/mcpanel mcpanel" \
    "$(command_update --source local)" \
    "local source selection"
  assert_fails "unknown source" command_install --source archive
  assert_fails "release with local source" command_update --source local --release main
  assert_fails "unsafe release tag" command_update --release feature/main
}

test_rid_detection() {
  # shellcheck disable=SC2329
  assert_equal "linux-x64" "$(uname() { printf 'x86_64\n'; }; detect_rid)" "x64 detection"
  # shellcheck disable=SC2329
  assert_equal "linux-arm64" "$(uname() { printf 'aarch64\n'; }; detect_rid)" "ARM64 detection"
  assert_fails "unsupported architecture" bash -c \
    'export MCPANEL_SOURCE_ONLY=1; source ./mcpanel.sh; uname() { printf "riscv64\n"; }; detect_rid'
}

test_release_validation() {
  local commit="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" prepared
  create_fixture_release main "$commit"
  prepared="$(prepare_remote_release main linux-x64 "$test_root/valid-work")" || fail "valid release was rejected"
  [[ -f "$prepared/artifact/McPanel.Api" ]] || fail "prepared artifact is missing the executable"
  [[ "$(< "$prepared/commit")" == "$commit" ]] || fail "prepared commit was not recorded"

  cp -a -- "$test_root/releases/main" "$test_root/releases/malformed"
  printf 'schema=2\n' > "$test_root/releases/malformed/$RELEASE_MANIFEST_NAME"
  assert_fails "malformed manifest" prepare_remote_release_attempt malformed linux-x64 "$test_root/malformed-work"

  cp -a -- "$test_root/releases/main" "$test_root/releases/bad-checksum"
  sed -i 's/^linux_x64_sha256=.*/linux_x64_sha256=0000000000000000000000000000000000000000000000000000000000000000/' \
    "$test_root/releases/bad-checksum/$RELEASE_MANIFEST_NAME"
  assert_fails "checksum mismatch" prepare_remote_release_attempt bad-checksum linux-x64 "$test_root/checksum-work"

  cp -a -- "$test_root/releases/main" "$test_root/releases/missing"
  rm -- "$test_root/releases/missing/mcpanel-$commit-linux-x64.tar.gz"
  assert_fails "missing asset" prepare_remote_release_attempt missing linux-x64 "$test_root/missing-work"
}

test_unsafe_archive() {
  local release="unsafe" commit="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  local release_dir="$test_root/releases/$release" payload="$test_root/unsafe-payload"
  local installer archive
  create_fixture_release "$release" "$commit"
  installer="$release_dir/mcpanel-$commit.sh"
  archive="$release_dir/mcpanel-$commit-linux-x64.tar.gz"
  mkdir -p -- "$payload"
  printf 'bad\n' > "$payload/file"
  tar --create --gzip --file "$archive" --directory "$test_root" \
    --transform='s|^unsafe-payload|../escape|' unsafe-payload
  {
    printf 'schema=1\ncommit=%s\n' "$commit"
    printf 'script_sha256=%s\n' "$(sha256sum --binary -- "$installer" | awk '{print $1}')"
    printf 'linux_x64_sha256=%s\n' "$(sha256sum --binary -- "$archive" | awk '{print $1}')"
    printf 'linux_arm64_sha256=%s\n' "$(sha256sum --binary -- "$release_dir/mcpanel-$commit-linux-arm64.tar.gz" | awk '{print $1}')"
  } > "$release_dir/$RELEASE_MANIFEST_NAME"
  assert_fails "parent path in archive" prepare_remote_release_attempt "$release" linux-x64 "$test_root/unsafe-work"
}

test_retry_and_handoff() {
  local release="retry" commit="cccccccccccccccccccccccccccccccccccccccc"
  local marker="$test_root/first-download" prepared handoff_log="$test_root/handoff.log"
  local original_download_definition actual_release="self-refresh"
  local actual_commit="ffffffffffffffffffffffffffffffffffffffff" actual_dir actual_prepared
  local fake_bin="$test_root/fake-bin" sudo_log="$test_root/sudo.log" current_path="$PATH"
  create_fixture_release "$release" "$commit"
  original_download_definition="$(declare -f download_release_asset)"
  download_release_asset() {
    local requested_release="$1" asset_name="$2" destination="$3"
    if [[ "$asset_name" == "$RELEASE_MANIFEST_NAME" && ! -e "$marker" ]]; then
      : > "$marker"
      printf 'incomplete\n' > "$destination"
      return 0
    fi
    curl --fail --silent --show-error --output "$destination" \
      "$GITHUB_RELEASE_BASE_URL/$requested_release/$asset_name"
  }
  prepared="$(prepare_remote_release "$release" linux-x64 "$test_root/retry-work")" || fail "release retry did not recover"
  [[ "$prepared" == "$test_root/retry-work/attempt-2" ]] || fail "release retry did not use the second attempt"
  eval "$original_download_definition"

  export MCPANEL_HANDOFF_LOG="$handoff_log"
  invoke_prepared_installer "$prepared/mcpanel-$commit.sh" update "$prepared/artifact" "$release" "$commit" linux-x64 \
    /opt/mcpanel /etc/mcpanel /var/lib/mcpanel mcpanel '' '' tester
  [[ "$(< "$handoff_log")" == "__apply-prepared update $prepared/artifact $release $commit linux-x64 /opt/mcpanel /etc/mcpanel /var/lib/mcpanel mcpanel   tester" ]] || \
    fail "refreshed installer handoff arguments were incorrect"
  [[ "$(wc -l < "$handoff_log")" -eq 1 ]] || fail "refreshed installer ran more than once"

  create_fixture_release "$actual_release" "$actual_commit"
  actual_dir="$test_root/releases/$actual_release"
  # Keep the child on the mocked sudo path even when the test runner is root.
  sed '/^is_root() {$/,/^}$/c\is_root() { return 1; }' \
    "$test_repo_root/mcpanel.sh" > "$actual_dir/mcpanel-$actual_commit.sh"
  chmod 0755 "$actual_dir/mcpanel-$actual_commit.sh"
  sed -i "s/^script_sha256=.*/script_sha256=$(sha256sum --binary -- "$actual_dir/mcpanel-$actual_commit.sh" | awk '{print $1}')/" \
    "$actual_dir/$RELEASE_MANIFEST_NAME"
  actual_prepared="$(prepare_remote_release "$actual_release" linux-x64 "$test_root/self-refresh-work")" || \
    fail "the real refreshed installer could not be prepared"
  mkdir -p -- "$fake_bin"
  # shellcheck disable=SC2016
  printf '#!/usr/bin/env bash\nif [[ "$*" == "-n true" ]]; then exit 0; fi\nprintf "%%s\\n" "$*" >> "$MCPANEL_SUDO_LOG"\n' > "$fake_bin/sudo"
  chmod 0755 "$fake_bin/sudo"
  export MCPANEL_SUDO_LOG="$sudo_log"
  export PATH="$fake_bin:$PATH"
  MCPANEL_SOURCE_ONLY=0 invoke_prepared_installer "$actual_prepared/mcpanel-$actual_commit.sh" update \
    "$actual_prepared/artifact" "$actual_release" "$actual_commit" linux-x64 \
    /opt/mcpanel /etc/mcpanel /var/lib/mcpanel mcpanel '' '' tester
  export PATH="$current_path"
  [[ "$(wc -l < "$sudo_log")" -eq 1 ]] || fail "the refreshed installer did not perform one privileged handoff"
  [[ "$(< "$sudo_log")" == "-n -- $actual_prepared/mcpanel-$actual_commit.sh __update $actual_prepared/artifact /opt/mcpanel /etc/mcpanel /var/lib/mcpanel mcpanel tester" ]] || \
    fail "the refreshed installer did not apply the prepared artifact"
}

test_release_identity() {
  local commit="dddddddddddddddddddddddddddddddddddddddd"
  write_artifact "$test_root/incoming" main "$commit" linux-x64
  write_artifact "$test_root/installed" main "$commit" linux-x64
  installed_release_matches "$test_root/incoming" "$test_root/installed" || fail "matching release was not detected"
  sed -i 's/dddddddddddddddddddddddddddddddddddddddd/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee/' \
    "$test_root/installed/$RELEASE_METADATA_NAME"
  if installed_release_matches "$test_root/incoming" "$test_root/installed"; then fail "different releases matched"; fi
}

test_import_option_parsing() {
  local source="$test_root/import-source" output
  mkdir -p -- "$source"
  (
    require_sudo_access() { :; }
    require_commands() { :; }
    sudo() { printf 'sudo|%s\n' "$*"; }
    output="$(command_import_server "$source" \
      --name "Imported world" --kind paper --version 1.21.8 \
      --launch-target paper.jar --java-runtime /usr/bin/java \
      --memory-mb 4096 --port 25570 --jvm-args "-Dfixture=true" \
      --accept-eula --non-interactive --json \
      --install-dir /srv/mcpanel --config-dir /srv/mcpanel-config \
      --data-dir /srv/mcpanel-data --service-name panel-test)"
    assert_equal \
      "sudo|-n -- $script_path __import-server $source /srv/mcpanel /srv/mcpanel-config /srv/mcpanel-data panel-test --name Imported world --kind paper --version 1.21.8 --launch-target paper.jar --java-runtime /usr/bin/java --memory-mb 4096 --port 25570 --jvm-args -Dfixture=true --accept-eula --non-interactive --json" \
      "$output" \
      "import handoff"
    local progress_log="$test_root/import-progress.log"
    sudo() {
      [[ -s "$progress_log" ]] || fail "import preparation was silent before the privileged handoff"
      printf 'sudo|%s\n' "$*"
    }
    command_import_server "$source" > /dev/null 2> "$progress_log"
    [[ "$(< "$progress_log")" == *"staged before any details are requested"* ]] || fail "import preparation did not explain the wait"
    assert_fails "unknown import option" command_import_server "$source" --unknown
    assert_fails "multiple import sources" command_import_server "$source" "$test_root"
  )
}

test_import_wrapper_flag_detection() {
  assert_equal "0 0" \
    "$(detect_import_wrapper_flags --jvm-args --dry-run --name --json)" \
    "import flags used as option values"
  assert_equal "1 1" \
    "$(detect_import_wrapper_flags --accept-eula --dry-run --json)" \
    "standalone import wrapper flags"
}

test_import_restart_json() {
  local result='{"ok":true,"serverId":"server-123","name":"Imported world","instanceDirectory":"/var/lib/mcpanel/instances/server-123"}'
  assert_equal \
    '{"ok":false,"code":"IMPORT_PANEL_RESTART_FAILED","message":"The import command finished, but the web panel did not become ready.","committed":true,"importResult":{"ok":true,"serverId":"server-123","name":"Imported world","instanceDirectory":"/var/lib/mcpanel/instances/server-123"}}' \
    "$(print_import_json_result "$result" 0 5)" \
    "restart failure preserves committed import details"
}

test_import_stops_panel_after_validation() {
  local fixture="$test_root/coordinated-import" install_dir config_dir data_dir source unit stop_marker output
  install_dir="$fixture/install"
  config_dir="$fixture/config"
  data_dir="$fixture/data"
  source="$fixture/source"
  unit="$fixture/mcpanel.service"
  stop_marker="$fixture/panel-stopped"
  mkdir -p -- "$install_dir" "$config_dir" "$data_dir/staging" "$source"
  printf 'ASPNETCORE_URLS=http://0.0.0.0:6050\n' > "$config_dir/mcpanel.env"
  printf '[Service]\n' > "$unit"
  printf 'server-port=25565\n' > "$source/server.properties"
  # shellcheck disable=SC2016
  printf '#!/usr/bin/env bash\nif [[ "$1" == "--mcpanel-import-stage" ]]; then mkdir -p -- "$3"; exit 0; fi\nexit 99\n' \
    > "$install_dir/McPanel.Api"
  chmod 0755 "$install_dir/McPanel.Api"

  (
    require_root() { :; }
    require_commands() { :; }
    systemd_service_unit() { printf '%s\n' "$unit"; }
    getent() { [[ "$1" == "passwd" && "$2" == "$PANEL_USER" ]] && printf '%s:x:999:999::/nonexistent:/usr/sbin/nologin\n' "$PANEL_USER"; }
    # shellcheck disable=SC2032
    chown() { :; }
    wait_for_active() { :; }
    wait_for_http() { :; }
    systemctl() {
      case "$1" in
        is-active) return 0 ;;
        stop)
          find "$data_dir/staging" -name import-ready -type f -print -quit | grep -q . || return 1
          : > "$stop_marker"
          ;;
        start) return 0 ;;
      esac
    }
    runuser() {
      local argument ready="" proceed="" attempt
      for argument in "$@"; do
        case "$argument" in
          MCPANEL_IMPORT_READY_FILE=*) ready="${argument#*=}" ;;
          MCPANEL_IMPORT_CONTINUE_FILE=*) proceed="${argument#*=}" ;;
        esac
      done
      [[ -n "$ready" && -n "$proceed" ]] || return 90
      : > "$ready"
      for attempt in {1..200}; do [[ -f "$proceed" ]] && break; sleep 0.01; done
      [[ -f "$proceed" && -f "$stop_marker" ]] || return 91
      printf '{"ok":true,"serverId":"server-123"}\n'
    }

    output="$(root_import_server "$source" "$install_dir" "$config_dir" "$data_dir" mcpanel \
      --name Imported --kind vanilla --version 1.21.8 --launch-target server.jar \
      --java-runtime /usr/bin/java --memory-mb 2048 --port 25565 --accept-eula --non-interactive --json)"
    assert_equal '{"ok":true,"serverId":"server-123"}' "$output" "coordinated import result"
    [[ -f "$stop_marker" ]] || fail "panel was not stopped for the import commit window"
  )
}

test_installed_status() (
  local config_dir="$test_root/status-config" failed=""
  mkdir -p "$config_dir"
  printf 'ASPNETCORE_URLS=http://0.0.0.0:6601\n' > "$config_dir/mcpanel.env"
  require_sudo_access() { :; }
  sudo_system() { [[ "$2" == __probe-url ]] && http_probe_url "$3"; }
  systemctl() { [[ "${!#}" != "$failed" ]]; }
  curl() { [[ "${!#}" == http://127.0.0.1:6601/health/ready && "$failed" != http ]]; }
  command_status --config-dir "$config_dir" --service-name panel >/dev/null || fail "installed status failed"
  for failed in panel.service panel-runtime.service http; do
    assert_fails "installed status while $failed is unavailable" command_status --config-dir "$config_dir" --service-name panel
  done
)

test_runtime_generation_wait() {
  (
    local pid_reads="$test_root/runtime-pid-reads"
    : > "$pid_reads"
    runtime_service_pid() {
      if [[ ! -s "$pid_reads" ]]; then printf 'read\n' >> "$pid_reads"; printf '101\n';
      else printf 'read\n' >> "$pid_reads"; printf '202\n'; fi
    }
    systemctl() { [[ "$1" == "is-active" && "$2" == "--quiet" && "$3" == "mcpanel-runtime.service" ]]; }
    runtime_socket_ready() { [[ "$1" == "/var/lib/mcpanel/runtime/control.sock" ]]; }
    sleep() { :; }

    wait_for_runtime_generation mcpanel-runtime.service /var/lib/mcpanel/runtime/control.sock 101 || \
      fail "runtime generation wait did not observe the replacement process"
    assert_equal "4" "$(wc -l < "$pid_reads")" "runtime generation stability checks"
  )
}

test_service_security_contract() {
  local panel_unit runtime_unit instances_mode_count
  panel_unit="$(render_panel_unit /opt/mcpanel /etc/mcpanel /var/lib/mcpanel mcpanel)"
  runtime_unit="$(render_runtime_unit /opt/mcpanel /etc/mcpanel /var/lib/mcpanel)"
  [[ "$panel_unit" != *'LoadCredential='* ]] || fail "panel setup must not depend on systemd credentials"
  [[ "$panel_unit" != *'MCPANEL_SETUP_TOKEN'* ]] || fail "panel unit must not configure a persisted token"
  [[ "$panel_unit" == *'StandardOutput=journal'* ]] || fail "startup token must reach the journal"
  [[ "$panel_unit" == *"UMask=0077"* ]] || fail "panel private umask changed"
  [[ "$panel_unit" != *"RestrictSUIDSGID=yes"* ]] || fail "panel unit blocks regular-instance setgid permission normalization"
  [[ "$runtime_unit" == *"UMask=0007"* ]] || fail "runtime group-writable umask is missing"
  [[ "$runtime_unit" == *"RestrictSUIDSGID=yes"* ]] || fail "runtime setuid/setgid restriction is missing"
  [[ "$runtime_unit" != *"LoadCredential="* ]] || fail "runtime service should not receive the setup credential"
  # Match the literal installer variable, not its value in this test process.
  # shellcheck disable=SC2016
  instances_mode_count="$(grep -c -- '-m 2750 -- "$data_dir/instances"' "$test_repo_root/mcpanel.sh")"
  [[ "$instances_mode_count" -eq 2 ]] || fail "instances parent must be setgid and group-readable, but not group-writable"
  if grep -q 'MCPANEL_SETUP_TOKEN=' "$test_repo_root/mcpanel.sh"; then
    fail "installer still accepts setup tokens from the environment file"
  fi
  if grep -q 'setup_token_file=' "$test_repo_root/mcpanel.sh"; then
    fail "installer still accepts the retired setup-token file"
  fi
}

test_distribution_minimum() {
  local version
  for version in 12 12.12 13; do
    validate_distribution_version debian "$version"
  done
  for version in 22.04 22.10 24.04 26.04; do
    validate_distribution_version ubuntu "$version"
  done
  for version in 10 11 11.11 '' sid; do
    assert_fails "unsupported Debian version: $version" validate_distribution_version debian "$version"
  done
  for version in 20.04 21.10 22.03 '' unknown; do
    assert_fails "unsupported Ubuntu version: $version" validate_distribution_version ubuntu "$version"
  done
  assert_fails "unsupported distribution" validate_distribution_version alpine 3.23
}

test_systemd_minimum() {
  (
    # validate_host invokes this test stub indirectly.
    # shellcheck disable=SC2317,SC2329
    systemctl() { printf 'systemd 246 (246.1)\n'; }
    assert_fails "systemd 246" validate_host
  )
  (
    # validate_host invokes this test stub indirectly.
    # shellcheck disable=SC2317,SC2329
    systemctl() { printf 'systemd 247 (247.1)\n'; }
    validate_host >/dev/null || fail "systemd 247 was rejected"
  )
}

test_setup_wizard() {
  local fixture="$test_root/setup-wizard" install_dir="$test_root/setup-wizard/install"
  local config_dir="$test_root/setup-wizard/config" data_dir="$test_root/setup-wizard/data" output
  local tty_fixture="$test_root/setup-wizard/tty" tty_stderr="$test_root/setup-wizard/stderr"
  mkdir -p -- "$fixture"

  output="$({
    require_commands() { :; }
    validate_host() { :; }
    wizard_open_tty() { :; }
    wizard_close_tty() { :; }
    wizard_prompt() { printf -v "$1" '%s' "$3"; }
    wizard_confirm() { return 0; }
    command_install() { printf 'install|%s\n' "$*"; }
    command_update() { fail "fresh setup selected update"; }
    command_setup --install-dir "$install_dir" --config-dir "$config_dir" --data-dir "$data_dir"
  })"
  [[ "$output" == *"install|--source github --release main --listen-address 0.0.0.0 --port 6050 --install-dir $install_dir --config-dir $config_dir --data-dir $data_dir --service-name mcpanel"* ]] || \
    fail "setup wizard did not pass its default install values"

  output="$({
    require_commands() { :; }
    validate_host() { :; }
    wizard_open_tty() { :; }
    wizard_close_tty() { :; }
    wizard_prompt() { fail "explicit network settings unexpectedly prompted"; }
    wizard_confirm() { return 0; }
    command_install() { printf 'install|%s\n' "$*"; }
    command_update() { fail "fresh setup selected update"; }
    command_setup --listen-address 192.168.1.20 --port 6500 \
      --install-dir "$install_dir" --config-dir "$config_dir" --data-dir "$data_dir"
  })"
  [[ "$output" == *"--listen-address 192.168.1.20 --port 6500"* ]] || \
    fail "setup wizard did not preserve explicit network settings"

  mkdir -p -- "$install_dir"
  printf '#!/usr/bin/env bash\n' > "$install_dir/McPanel.Api"
  output="$({
    require_commands() { :; }
    validate_host() { :; }
    wizard_open_tty() { :; }
    wizard_close_tty() { :; }
    wizard_prompt() { fail "existing setup prompted for network settings"; }
    wizard_confirm() { return 0; }
    command_install() { fail "existing setup selected install"; }
    command_update() { printf 'update|%s\n' "$*"; }
    command_setup --install-dir "$install_dir" --config-dir "$config_dir" --data-dir "$data_dir"
  })"
  [[ "$output" == *"update|--source github --release main --install-dir $install_dir --config-dir $config_dir --data-dir $data_dir --service-name mcpanel"* ]] || \
    fail "setup wizard did not select update for an existing installation"

  output="$({
    require_commands() { :; }
    validate_host() { :; }
    wizard_open_tty() { :; }
    wizard_close_tty() { :; }
    wizard_prompt() { :; }
    wizard_confirm() { return 1; }
    command_install() { fail "cancelled setup performed an install"; }
    command_update() { fail "cancelled setup performed an update"; }
    command_setup --install-dir "$install_dir" --config-dir "$config_dir" --data-dir "$data_dir"
  })"
  [[ "$output" == *"Setup cancelled."* ]] || fail "cancelled setup did not report cancellation"

  : > "$tty_fixture"
  (
    terminal_path() { printf '%s\n' "$tty_fixture"; }
    wizard_open_tty
    printf 'wizard stderr remains visible\n' >&2
    wizard_close_tty
  ) 2> "$tty_stderr"
  grep -Fq 'wizard stderr remains visible' "$tty_stderr" || \
    fail "opening the wizard terminal permanently redirected stderr"
}

test_sudo_access() {
  (
    local authenticated=0 prompts=0
    require_commands() { :; }
    interactive_terminal_available() { return 0; }
    sudo() {
      if [[ "$1" == "-n" && "$2" == "true" ]]; then ((authenticated)); return; fi
      return 1
    }
    sudo_validate_interactively() { authenticated=1; prompts=$((prompts + 1)); }
    require_sudo_access
    assert_equal "1" "$prompts" "sudo prompt count"
    assert_equal "noninteractive" "$sudo_mode" "cached sudo mode"
  )
  (
    local prompts=0 handoffs=0
    sudo_mode="noninteractive"
    require_commands() { :; }
    interactive_terminal_available() { return 0; }
    sudo_validate_interactively() { prompts=$((prompts + 1)); }
    sudo() {
      if [[ "$1" == "-n" ]]; then return 1; fi
      if [[ "$1" == "--" && "$2" == "root-operation" ]]; then
        handoffs=$((handoffs + 1))
        return 0
      fi
      return 1
    }
    require_sudo_access
    assert_equal "1" "$prompts" "non-caching sudo validation count"
    assert_equal "interactive" "$sudo_mode" "non-caching sudo mode"
    sudo_system root-operation
    assert_equal "1" "$handoffs" "interactive sudo handoff count"
  )
  (
    # shellcheck disable=SC2317,SC2329 # These stubs are invoked through assert_fails.
    require_commands() { :; }
    # shellcheck disable=SC2317,SC2329
    interactive_terminal_available() { return 1; }
    # shellcheck disable=SC2317,SC2329
    sudo() { return 1; }
    assert_fails "headless sudo authentication" require_sudo_access
  )
}

test_system_manager_command() {
  local manager_dir="$test_root/global-bin" target="$test_command_path"
  local updated_manager="$test_root/updated-manager" manager_backup
  local test_unit_dir="$test_root/systemd-units"
  mkdir -p -- "$manager_dir" "$test_unit_dir"
  (
    install() {
      local -a filtered=()
      while (($#)); do
        case "$1" in
          -o|-g) shift 2 ;;
          *) filtered+=("$1"); shift ;;
        esac
      done
      command install "${filtered[@]}"
    }
    systemd_unit_directory() { printf '%s\n' "$test_unit_dir"; }

    install_system_manager_command "$test_repo_root/mcpanel.sh"
    is_system_manager_file "$target" || fail "global command was not installed with its marker"
    assert_equal "755" "$(stat -c '%a' "$target")" "global command mode"

    manager_backup="$(backup_system_manager_command)"
    cp -- "$test_repo_root/mcpanel.sh" "$updated_manager"
    printf '\n# updated-manager-fixture\n' >> "$updated_manager"
    install_system_manager_command "$updated_manager"
    grep -Fq '# updated-manager-fixture' "$target" || fail "global command was not refreshed"
    restore_system_manager_command "$manager_backup"
    if grep -Fq '# updated-manager-fixture' "$target"; then fail "global command rollback did not restore its backup"; fi
    rm -f -- "$manager_backup"

    {
      printf '[Unit]\nDescription=MC Panel Minecraft server manager\n'
      printf '[Service]\nExecStart=/srv/other-mcpanel/McPanel.Api\n'
    } > "$test_unit_dir/other-mcpanel.service"
    remove_system_manager_command_if_unused >/dev/null
    is_system_manager_file "$target" || fail "shared global command was removed while another installation exists"
    rm -f -- "$test_unit_dir/other-mcpanel.service"
    remove_system_manager_command_if_unused >/dev/null
    [[ ! -e "$target" ]] || fail "unused global command was not removed"

    printf '#!/usr/bin/env bash\nprintf unrelated\\n\n' > "$target"
    chmod 0755 "$target"
    assert_fails "unrelated global command collision" install_system_manager_command "$test_repo_root/mcpanel.sh"
    remove_system_manager_command >/dev/null
    grep -Fq 'unrelated' "$target" || fail "unrelated global command was removed"

    rm -f -- "$target"
    ln -s -- "$test_repo_root/mcpanel.sh" "$target"
    assert_fails "symbolic-link global command collision" validate_system_manager_target
    rm -f -- "$target"
  )
}

test_global_command_scope() {
  local global_copy="$test_root/standalone-bin/mcpanel" output
  mkdir -p -- "$(dirname -- "$global_copy")"
  cp -- "$test_repo_root/mcpanel.sh" "$global_copy"
  chmod 0755 "$global_copy"
  output="$(MCPANEL_SOURCE_ONLY=0 "$global_copy" help)"
  [[ "$output" != *"build OUTPUT"* ]] || fail "global command advertised checkout-only build support"
  assert_fails "global build command" env MCPANEL_SOURCE_ONLY=0 "$global_copy" build "$test_root/build-output"
  assert_fails "global local-source update" env MCPANEL_SOURCE_ONLY=0 "$global_copy" update --source local
}

test_recovery_configuration_access() (
  local fixture="$test_root/recovery-access"
  local config_dir="$fixture/config" data_dir="$fixture/data"
  mkdir -p "$config_dir"
  printf 'ASPNETCORE_URLS=http://0.0.0.0:6050\n' > "$config_dir/mcpanel.env"
  chmod 0600 "$config_dir/mcpanel.env"
  validate_access_user() { :; }
  id() {
    case "$*" in
      '-u fixture-user') printf '1000\n' ;;
      '-u root') printf '0\n' ;;
      *) fail "unexpected identity lookup in recovery fixture: $*" ;;
    esac
  }
  usermod() { printf '%s\n' "$*" >> "$fixture/group-membership"; }
  find() { :; }
  chown() { printf '%s\n' "$*" >> "$fixture/ownership"; }
  install() {
    local -a args=()
    while (($#)); do
      case "$1" in -o|-g) shift 2 ;; *) args+=("${1/\/etc\/credstore/$fixture/credentials}"); shift ;; esac
    done
    command install "${args[@]}"
  }
  configure_access_layout "$config_dir" "$data_dir" fixture-user
  assert_equal "-a -G $PANEL_GROUP fixture-user" "$(cat "$fixture/group-membership")" "regular user gains panel group access"
  assert_equal "640" "$(stat -c %a "$config_dir/mcpanel.env")" "recovery configuration readable by panel group"
  grep -Fxq "root:$PANEL_GROUP $config_dir/mcpanel.env" "$fixture/ownership" || fail "recovery config does not belong to panel group"
  assert_equal 'ASPNETCORE_URLS=http://0.0.0.0:6050' "$(cat "$config_dir/mcpanel.env")" "existing environment preserved"
  [[ ! -e "$fixture/credentials" && ! -e "$data_dir/keys/setup-token" ]] || fail "access layout wrote a setup token"
  local group_changes
  group_changes="$(cat "$fixture/group-membership")"
  configure_access_layout "$config_dir" "$data_dir" root
  assert_equal "$group_changes" "$(cat "$fixture/group-membership")" "root requires no group membership change"
  assert_equal "" "$(report_access_user root)" "root requires no sign-out instruction"
)

test_runtime_dependencies() (
  local fixture="$test_root/runtime-dependencies" fixture_architecture="amd64" apt_failure="" before
  mkdir -p "$fixture"
  require_root() { :; }
  dpkg() { [[ "$*" == --print-architecture ]] || fail "unexpected dpkg invocation"; printf '%s\n' "$fixture_architecture"; }
  dpkg-query() { cat "$fixture/installed"; }
  apt-cache() {
    [[ "$*" == pkgnames ]] || fail "unexpected apt-cache invocation"
    printf '%s\n' libicu-dev libicu72 libicu78 libicu78:i386 libssl3 libssl3t64
  }
  apt-get() {
    printf '%s\n' "$*" >> "$fixture/apt.log"
    [[ "$1" != "$apt_failure" ]] || return 1
    if [[ "$1" == install ]]; then
      [[ "${DEBIAN_FRONTEND:-}" == noninteractive ]] || fail "dependency installation may prompt"
      [[ "$*" == 'install --yes --no-install-recommends libicu78 libssl3t64' ]] || fail "wrong runtime packages: $*"
      if [[ "$apt_failure" != no-change ]]; then
        printf 'libicu78:%s\t%s\tinstalled\nlibssl3t64:%s\t%s\tinstalled\n' \
          "$fixture_architecture" "$fixture_architecture" "$fixture_architecture" "$fixture_architecture" >> "$fixture/installed"
      fi
    fi
  }

  for fixture_architecture in amd64 arm64; do
    printf 'ca-certificates\tall\tinstalled\ntzdata\tall\tinstalled\n' > "$fixture/installed"
    for package in libc6 libgcc-s1 libgssapi-krb5-2 libstdc++6 zlib1g; do
      printf '%s\t%s\tinstalled\n' "$package" "$fixture_architecture" >> "$fixture/installed"
    done
    # Foreign-architecture ICU, dev packages, and unpacked libraries do not count.
    printf 'libicu78:i386\ti386\tinstalled\nlibicu-dev\t%s\tinstalled\nlibssl3t64\t%s\tunpacked\n' \
      "$fixture_architecture" "$fixture_architecture" >> "$fixture/installed"
    assert_equal $'libicu[0-9]+\nlibssl3(t64)?' "$(missing_runtime_dependencies)" "missing native libraries"
    for apt_failure in update install no-change; do
      assert_fails "dependency setup failure: $apt_failure" ensure_runtime_dependencies
    done
    apt_failure=""
    ensure_runtime_dependencies >/dev/null
    assert_equal "" "$(missing_runtime_dependencies)" "native dependencies installed for $fixture_architecture"
    before="$(cat "$fixture/apt.log")"
    ensure_runtime_dependencies
    assert_equal "$before" "$(cat "$fixture/apt.log")" "complete host does not contact APT"
  done
)

test_startup_token_report() (
  local fixture="$test_root/startup-token" output mode=normal
  local fixture_invocation=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa replacement=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
  local fixture_token=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
  mkdir -p "$fixture"
  systemctl() {
    assert_equal 'show --property InvocationID --value custom-panel.service' "$*" 'startup invocation query'
    if [[ "$mode" == restart && -e "$fixture/journal-read" ]]; then printf '%s\n' "$replacement";
    else printf '%s\n' "$fixture_invocation"; fi
  }
  journalctl() {
    [[ "$*" == *"_SYSTEMD_INVOCATION_ID=$fixture_invocation" || "$*" == *"_SYSTEMD_INVOCATION_ID=$replacement" ]] || fail 'journal query was not scoped to the current invocation'
    if [[ "$mode" == missing ]]; then return 1; fi
    if [[ "$mode" == restart && "$*" == *"_SYSTEMD_INVOCATION_ID=$fixture_invocation" ]]; then
      touch "$fixture/journal-read"
      printf 'First-run setup token: %064d\n' 0
    else
      printf 'unrelated startup message\n      First-run setup token: %s\n' "$fixture_token"
    fi
  }
  sleep() { :; }
  output="$(report_setup_token custom-panel)"
  [[ "$output" == *"First-run setup token: $fixture_token"* ]] || fail 'installer did not display the startup token'
  mode=restart
  output="$(report_setup_token custom-panel)"
  [[ "$output" == *"First-run setup token: $fixture_token"* && "$output" != *'0000000000000000'* ]] || fail 'installer displayed a token from an old process'
  mode=missing
  output="$(report_setup_token custom-panel)"
  [[ "$output" == *'sudo journalctl -u custom-panel.service'* && "$output" != *"$fixture_token"* ]] || fail 'missing journal should show retrieval instructions'
)

test_startup_token_report
test_runtime_dependencies
test_recovery_configuration_access
test_option_parsing
test_rid_detection
test_release_validation
test_unsafe_archive
test_retry_and_handoff
test_release_identity
test_import_option_parsing
test_import_wrapper_flag_detection
test_import_restart_json
test_import_stops_panel_after_validation
test_runtime_generation_wait
test_installed_status
test_service_security_contract
test_distribution_minimum
test_systemd_minimum
test_setup_wizard
test_sudo_access
test_system_manager_command
test_global_command_scope
printf 'MC Panel installer tests passed.\n'
