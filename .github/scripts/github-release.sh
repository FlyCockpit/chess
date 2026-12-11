#!/usr/bin/env bash
set -euo pipefail

repo="repos/$GITHUB_REPOSITORY"
assets="$RUNNER_TEMP/release-assets"
tag="$RELEASE_TAG"
prerelease=false
if [[ "$tag" = *-* ]]; then prerelease=true; fi

fail() {
  echo "::error::$*" >&2
  exit 1
}

release_for_tag() {
  gh api --paginate "$repo/releases?per_page=100" |
    jq -cs --arg tag "$tag" '[.[][] | select(.tag_name == $tag)] | if length <= 1 then .[0] else error("duplicate releases for tag") end'
}

tag_commit() {
  local object sha
  object="$(gh api "$repo/git/matching-refs/tags/$tag" |
    jq -c --arg ref "refs/tags/$tag" '.[] | select(.ref == $ref) | .object')" || return 1
  if [ -z "$object" ]; then return 0; fi
  while [ "$(jq -r .type <<< "$object")" = tag ]; do
    sha="$(jq -er .sha <<< "$object")" || return 1
    object="$(gh api "$repo/git/tags/$sha" | jq -ec .object)" || return 1
  done
  jq -er 'select(.type == "commit") | .sha' <<< "$object"
}

newest_stable_tag() {
  {
    printf '%s\n' "$tag"
    gh api --paginate "$repo/releases?per_page=100" |
      jq -r '.[] | select(.draft == false and .prerelease == false) | .tag_name
        | select(test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))'
  } | sed -E 's/(v|\.)0+([0-9])/\1\2/g' | LC_ALL=C sort -V | tail -n 1
}

release_matches_assets() {
  local actual
  actual="$(jq -r '.assets[] | "\(.digest // "" | sub("^sha256:"; ""))  \(.name)"' <<< "$1" |
    LC_ALL=C sort)" || return 1
  [ "$actual" = "$expected" ] &&
    jq -e '.assets | all(.state == "uploaded")' <<< "$1" >/dev/null
}

release="$(release_for_tag)"
commit="$(tag_commit)"
if [ "$release" != null ]; then
  id="$(jq -er .id <<< "$release")"
  draft="$(jq -r .draft <<< "$release")"
  if [ "$draft" = true ]; then
    jq -e --arg sha "$GITHUB_SHA" --argjson pre "$prerelease" \
      '.target_commitish == $sha and .prerelease == $pre' <<< "$release" >/dev/null ||
      fail "Draft $tag belongs to a different release request."
    [ -z "$commit" ] || fail "Git tag $tag already exists before publication."
  else
    [ "$commit" = "$GITHUB_SHA" ] || fail "Published release $tag is not at $GITHUB_SHA."
  fi
else
  [ -z "$commit" ] || fail "Git tag $tag already exists without a release."
fi

case "$1" in
  prepare)
    mkdir -p "$assets"
    if [ "${draft:-true}" = false ]; then
      echo "published=true" >> "$GITHUB_OUTPUT"
      gh release download "$tag" --repo "$GITHUB_REPOSITORY" --pattern container-digests.txt --dir "$assets"
      digest="$(sha256sum "$assets/container-digests.txt")"
      jq -e --arg digest "sha256:${digest%% *}" '.assets | any(
        .name == "container-digests.txt" and .digest == $digest and .state == "uploaded"
      )' <<< "$release" >/dev/null || fail "Published container inventory did not verify."
    else
      echo "published=false" >> "$GITHUB_OUTPUT"
    fi
    ;;
  publish)
    [ "${draft:-true}" = true ] || fail "Release $tag is already public. Re-run to resume promotion."
    [ -s "$assets/container-digests.txt" ] || fail "Missing staged image inventory."
    expected="$(cd "$assets" && sha256sum -- * | LC_ALL=C sort)"
    if [ "$release" = null ]; then
      # Create the hidden draft before uploading so a partial upload is recoverable.
      id="$(gh api --method POST "$repo/releases" -f tag_name="$tag" -f target_commitish="$GITHUB_SHA" \
        -f name="$tag" -F generate_release_notes=true -F draft=true -F prerelease="$prerelease" --jq .id)"
      gh release upload "$tag" --repo "$GITHUB_REPOSITORY" "$assets"/*
    elif ! release_matches_assets "$release"; then
      gh release upload "$tag" --repo "$GITHUB_REPOSITORY" --clobber "$assets"/*
    fi

    latest=false
    if [ "$prerelease" = false ]; then
      newest="$(newest_stable_tag)"
      if [ "$newest" = "$tag" ]; then latest=true; fi
    fi

    for attempt in 1 2 3 4 5; do
      if release="$(gh api "$repo/releases/$id")" &&
        jq -e --arg sha "$GITHUB_SHA" --arg tag "$tag" --argjson pre "$prerelease" \
          '.draft and .tag_name == $tag and .target_commitish == $sha and .prerelease == $pre' <<< "$release" >/dev/null &&
        release_matches_assets "$release"; then
        commit="$(tag_commit)"
        [ -z "$commit" ] || fail "Git tag $tag appeared before publication."
        bash .github/scripts/release-images.sh check
        # The only commit point. GitHub publishes the draft and creates its tag together.
        gh api --method PATCH "$repo/releases/$id" -F draft=false -f make_latest="$latest" >/dev/null
        for readback in 1 2 3 4 5; do
          if public="$(gh api "$repo/releases/$id")" && commit="$(tag_commit)" &&
            [ "$commit" = "$GITHUB_SHA" ] && jq -e '.draft == false' <<< "$public" >/dev/null; then
            exit 0
          fi
          if [ "$readback" -lt 5 ]; then sleep 5; fi
        done
        fail "Could not verify published release $tag. Re-run to resume promotion."
      fi
      if [ "$attempt" -lt 5 ]; then sleep 5; fi
    done
    fail "Draft $tag does not contain exactly the verified release assets."
    ;;
  commit-alias)
    [ "${draft:-true}" = false ] || fail "Release $tag is still unpublished."
    # CLI-free releases can share a commit. An earlier retry repairs its
    # version tags while the most recently published version owns the SHA alias.
    owner="$(gh api --paginate "$repo/releases?per_page=100" |
      jq -ers --arg sha "$GITHUB_SHA" '[.[][] | select(.draft == false and .target_commitish == $sha)]
        | sort_by(.published_at, .id) | last | .tag_name')"
    if [ "$owner" = "$tag" ]; then echo "move=true" >> "$GITHUB_OUTPUT"; fi
    ;;
esac
