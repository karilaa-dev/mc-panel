#!/usr/bin/env bash
# Shared test assertions and fixture helpers for mcpanel shell suites.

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
  printf 'schema=1\nrelease=%s\ncommit=%s\nrid=%s\n' "$release" "$commit" "$rid" > "$artifact_dir/.mcpanel-release"
}

write_release_manifest() {
  local destination="$1" commit="$2" script_sha="$3" x64_sha="$4" arm64_sha="$5"
  printf 'schema=1\ncommit=%s\nscript_sha256=%s\nlinux_x64_sha256=%s\nlinux_arm64_sha256=%s\n' \
    "$commit" "$script_sha" "$x64_sha" "$arm64_sha" > "$destination"
}
