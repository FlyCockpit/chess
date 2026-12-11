#!/usr/bin/env bash
set -euo pipefail

# Usage: release-images.sh stage|check|publish|commit-alias|latest
mode=$1
inventory="$RUNNER_TEMP/release-assets/container-digests.txt"

fail() {
  echo "::error::$*" >&2
  exit 1
}

if [ "$mode" = stage ]; then
  mkdir -p "$(dirname "$inventory")"
  : > "$inventory"
  annotations=(
    --annotation "index:org.opencontainers.image.source=https://github.com/$GITHUB_REPOSITORY"
    --annotation "index:org.opencontainers.image.revision=$GITHUB_SHA"
    --annotation "index:org.opencontainers.image.version=${RELEASE_TAG#v}"
  )
  for name in app worker; do
    repository="$IMAGE"
    if [ "$name" = worker ]; then repository="$IMAGE-worker"; fi
    sources=()
    for arch in amd64 arm64; do
      digest="$(cat "$RUNNER_TEMP/digests/container-digest-$name-$arch/digest")"
      [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "Invalid $name/$arch digest."
      sources+=("$repository@$digest")
    done
    # Buildx's dry-run prints the index bytes followed by one newline.
    manifest="$(docker buildx imagetools create --dry-run "${annotations[@]}" "${sources[@]}")"
    sum="$(printf '%s' "$manifest" | sha256sum)"
    digest="sha256:${sum%% *}"
    docker buildx imagetools create --tag "$repository@$digest" "${annotations[@]}" "${sources[@]}"
    staged="$(docker buildx imagetools inspect "$repository@$digest" --format '{{json .Manifest}}' | jq -er .digest)"
    [ "$staged" = "$digest" ] || fail "Could not verify $repository@$digest."
    printf '%s@%s\n' "$repository" "$digest" >> "$inventory"
    printf '%s-digest=%s\n' "$name" "$digest" >> "$GITHUB_OUTPUT"
  done
  exit 0
fi

resolve() {
  local ref=$1 result
  if result="$(docker buildx imagetools inspect "$ref" --format '{{json .Manifest}}' 2>&1)"; then
    jq -er '.digest | select(test("^sha256:[0-9a-f]{64}$"))' <<< "$result"
  elif [[ "$result" != *"$ref: not found"* ]]; then
    printf '%s\n' "$result" >&2
    return 1
  fi
}

mapfile -t refs < "$inventory"
[ "${#refs[@]}" -eq 2 ] || fail "Expected exactly two release image digests."
images=("$IMAGE" "$IMAGE-worker")
if [ "$mode" = latest ]; then
  if [[ "$RELEASE_TAG" == *-* ]]; then exit 0; fi
  version="${RELEASE_TAG#v}"
  # Check both aliases before writing either. A newer release can opt out of
  # GHCR latest, or fail between updating app and worker.
  for repository in "${images[@]}"; do
    existing="$(resolve "$repository:latest")"
    if [ -z "$existing" ]; then continue; fi
    # Every publisher labeled the platform configs, including releases that
    # predate index annotations. Both native images must agree.
    current="$(docker buildx imagetools inspect "$repository@$existing" --format '{{json .Image}}' |
      jq -er '[.[] | select(.os == "linux")]
        | select(map(.architecture) | sort == ["amd64", "arm64"])
        | map(.config.Labels["org.opencontainers.image.version"])
        | unique | select(length == 1) | .[0]
        | select(type == "string" and test("^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$"))')" ||
      fail "Could not verify the version of $repository:latest."
    # The old workflow allowed prereleases on latest. The target is stable,
    # so it outranks a prerelease with the same major, minor and patch.
    current_core="$(printf '%s\n' "${current%%-*}" | sed -E 's/(^|\.)0+([0-9])/\1\2/g')"
    newest="$(printf '%s\n' "$version" "$current_core" | LC_ALL=C sort -V | tail -n 1)"
    if [ "$newest" != "$version" ]; then
      echo "$repository:latest is already on $current. Leaving both latest tags in place."
      exit 0
    fi
  done
fi
for i in 0 1; do
  repository="${images[i]}"
  ref="${refs[i]}"
  digest="${ref#"$repository@"}"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "Invalid release digest for $repository."
  [ "$(resolve "$ref")" = "$digest" ] || fail "Missing staged image $ref."

  tags=("$RELEASE_TAG" "${RELEASE_TAG#v}")
  if [ "$mode" = commit-alias ]; then tags=("sha-$GITHUB_SHA"); fi
  if [ "$mode" = latest ]; then tags=(latest); fi
  for tag in "${tags[@]}"; do
    target="$repository:$tag"
    existing="$(resolve "$target")"
    if [ "$existing" = "$digest" ]; then continue; fi
    if [[ "$mode" = check || "$mode" = publish ]] && [ -n "$existing" ]; then
      fail "$target already points to $existing, expected $digest."
    fi
    if [ "$mode" != check ]; then
      docker buildx imagetools create --tag "$target" "$ref"
      [ "$(resolve "$target")" = "$digest" ] || fail "Could not verify $target."
    fi
  done
done
