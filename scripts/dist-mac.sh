#!/usr/bin/env bash
# Builds the Mac download on a Mac: one app for Apple silicon and Intel Macs, as a disk image and
# as a zip. The work is done in stages, so that Apple's check, which can take minutes or most of an
# hour, never holds up or throws away a build.
#
#   bash scripts/dist-mac.sh                  every stage that applies, one after the other
#   bash scripts/dist-mac.sh build            builds the app, the disk image and the zip, and signs
#                                             them when the certificate is set
#   bash scripts/dist-mac.sh submit           sends the signed app (the zip) to Apple to be checked
#                                             ("notarised") and writes down the submission id
#   bash scripts/dist-mac.sh wait [minutes]   asks Apple once a minute what became of it, for 20
#                                             minutes unless told otherwise. Once Apple has accepted
#                                             the app, attaches Apple's ticket to it, makes the disk
#                                             image again around it, signs that, sends it to Apple
#                                             and asks about it within the same minutes
#   bash scripts/dist-mac.sh finish           attaches Apple's ticket to that disk image, checks that
#                                             the app in it carries its own, makes the zip again from
#                                             that app, gives both files their final names and checks
#                                             them
#   bash scripts/dist-mac.sh finish --dry-run rehearses `finish` on a test build: everything but
#                                             Apple's part, and no file gets a final name
#   bash scripts/dist-mac.sh status           says where the build stands
#   bash scripts/dist-mac.sh dmg              prints the path of the disk image as it stands now
#
# Why Apple checks two things: people copy the app out of the disk image, so the app must carry
# Apple's ticket itself. Then a Mac that has no connection the first time the app is opened still
# knows that Apple has checked it. A ticket can only be attached to what Apple has checked, so the
# app goes to Apple first, the disk image is made around the app with its ticket, and that disk
# image goes to Apple in turn.
#
# What a file is can be read from its name:
#
#   Garnet-PDF-<version>-mac-unsigned-test.dmg and .zip
#       No certificate was set. The app has a local signature only: it runs on the Mac that built it
#       and on test machines, other people's Macs refuse it. For testing, never for the website.
#   Garnet-PDF-<version>-mac-signed-not-notarised.dmg and .zip
#       Signed with the Developer ID certificate, with the hardened runtime. Apple has not checked
#       it, or its ticket is not attached. The zip is what goes to Apple first. Not for the website
#       either.
#   mac-for-apple/Garnet-PDF-<version>-mac.dmg
#       The disk image made around the app with Apple's ticket, sent to Apple. It is made under the
#       download's name, because its signature keeps the name it was signed under, and it stays in a
#       folder of its own until `finish` has checked it.
#   Garnet-PDF-<version>-mac.dmg and .zip
#       The download: signed, checked by Apple, ticket attached to the disk image and to the app in
#       it, accepted by Gatekeeper. Only `finish` gives a file this name in release/, after it has
#       checked exactly that.
#
# The certificate: CSC_LINK and CSC_KEY_PASSWORD, a "Developer ID Application" certificate as a .p12
# file (CSC_LINK is the file as base64 text, or its path). `build` signs with it, and so does `wait`,
# for the disk image it makes around the app with Apple's ticket. Apple's check: APPLE_API_KEY (an
# App Store Connect key: the path of the .p8 file, its text, or its text as base64), APPLE_API_KEY_ID
# and APPLE_API_ISSUER.
#
# Nothing is lost while Apple is busy. The signed files exist after `build`; the submission ids are
# in release/mac-notary.json, and the disk image of the second round is in release/mac-for-apple;
# `wait` and `finish` can be run again later, also on another Mac that has those files in release/.
#
# `wait` ends with 0 when Apple accepted the app and the disk image, with 75 when Apple is still
# working on one of them after the time given (nothing is wrong: run it again later), and with 1 when
# Apple refused one or could not be asked at all.
set -euo pipefail
cd "$(dirname "$0")/.."

stage="${1:-all}"
version="$(node -p "require('./package.json').version")"
release="release"
app="$release/mac-universal/Garnet PDF.app"
base="$release/Garnet-PDF-${version}-mac"
test_dmg="$base-unsigned-test.dmg"
test_zip="$base-unsigned-test.zip"
signed_dmg="$base-signed-not-notarised.dmg"
signed_zip="$base-signed-not-notarised.zip"
apple_dir="$release/mac-for-apple"
apple_dmg="$apple_dir/Garnet-PDF-${version}-mac.dmg"
final_dmg="$base.dmg"
final_zip="$base.zip"
state_file="$release/mac-state.txt"
notary_file="$release/mac-notary.json"
built_file="$release/mac-built-from.txt"
STILL_WAITING=75

die() {
  echo "$*" >&2
  exit 1
}
need_mac() {
  [ "$(uname -s)" = "Darwin" ] || die "dist-mac.sh must run on a Mac (the disk image, the signature and Apple's tools need macOS)."
}
# Where the build stands: none, test, signed, sent (the app is with Apple), sent-dmg (the app
# carries Apple's ticket and the disk image made around it is with Apple), accepted, refused or final.
state() { cat "$state_file" 2>/dev/null || echo none; }
set_state() {
  mkdir -p "$release"
  echo "$1" > "$state_file"
}
# A field of the JSON on standard input ("app.id" is the field id of the field app); empty when
# there is none.
json_field() {
  node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{try{const v=process.argv[1].split(".").reduce((o,k)=>(o==null?o:o[k]),JSON.parse(s));console.log(v==null?"":v)}catch{console.log("")}})' "$1"
}
sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }

# A disk image is opened read-only where only this script looks, and closed again: by
# close_disk_image, or at the end of the script whatever happened.
mounted=""
open_disk_image() {
  local place
  place="$(mktemp -d)"
  hdiutil attach "$1" -nobrowse -readonly -noverify -noautoopen -mountpoint "$place" >/dev/null || die "The disk image does not open: $1"
  mounted="$place"
}
close_disk_image() {
  if [ -n "$mounted" ]; then
    hdiutil detach "$mounted" -quiet || hdiutil detach "$mounted" -force -quiet || true
    mounted=""
  fi
}
key_file=""
cleanup() {
  close_disk_image
  if [ -n "$key_file" ]; then rm -f "$key_file"; fi
}
trap cleanup EXIT

# Apple's tools want the key as a file. Build machines keep the key itself in the variable.
apple_key() {
  : "${APPLE_API_KEY:?APPLE_API_KEY is needed to talk to Apple}"
  : "${APPLE_API_KEY_ID:?APPLE_API_KEY_ID is needed with APPLE_API_KEY}"
  : "${APPLE_API_ISSUER:?APPLE_API_ISSUER is needed with APPLE_API_KEY}"
  if [ ! -f "$APPLE_API_KEY" ]; then
    key_file="$(mktemp -d)/AuthKey_${APPLE_API_KEY_ID}.p8"
    if printf '%s' "$APPLE_API_KEY" | grep -q "BEGIN PRIVATE KEY"; then
      printf '%s\n' "$APPLE_API_KEY" > "$key_file"
    else
      printf '%s' "$APPLE_API_KEY" | base64 --decode > "$key_file"
    fi
    chmod 600 "$key_file"
    export APPLE_API_KEY="$key_file"
  fi
}
notary() {
  xcrun notarytool "$@" --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER"
}
# Sends a file to Apple without waiting for the answer and writes down what was sent in this round
# ("app" or "dmg"): the file, its checksum and the submission id. The id at the top of the record is
# the one Apple is working on now.
send_to_apple() {
  local round="$1" file="$2" result id
  if ! result="$(notary submit "$file" --output-format json)"; then
    echo "$result"
    die "The upload to Apple failed."
  fi
  id="$(printf '%s' "$result" | json_field id)"
  if [ -z "$id" ]; then
    echo "$result"
    die "Apple gave no submission id."
  fi
  node -e '
const fs = require("fs");
const [record, round, id, file, sum, version] = process.argv.slice(1);
let note = {};
try { note = JSON.parse(fs.readFileSync(record, "utf8")); } catch {}
note.version = version;
note.id = id;
note[round] = { id, file, sha256: sum, sent: new Date().toISOString() };
fs.writeFileSync(record, JSON.stringify(note, null, 2) + "\n");' \
    "$notary_file" "$round" "$id" "${file#"$release"/}" "$(sha256 "$file")" "$version"
  echo "Apple submission id: $id"
}

# What was made, for the record that travels with the files.
describe() {
  {
    echo "state: $(state)"
    echo "version: $version"
    echo "built from commit: $(cat "$built_file" 2>/dev/null || echo unknown)"
    if [ -d "$app" ]; then
      echo "processors: $(lipo -archs "$app/Contents/MacOS/Garnet PDF" 2>/dev/null)"
      echo "minimum macOS: $(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$app/Contents/Info.plist" 2>/dev/null)"
      echo "signature:"
      codesign --display --verbose=2 "$app" 2>&1 | sed 's/^/  /'
      echo "permissions asked of macOS (entitlements):"
      codesign --display --entitlements - "$app" 2>/dev/null | sed 's/^/  /' || true
    fi
    if [ -f "$notary_file" ]; then
      echo "Apple submission, the app: $(json_field app.id < "$notary_file")"
      if [ -n "$(json_field dmg.id < "$notary_file")" ]; then echo "Apple submission, the disk image: $(json_field dmg.id < "$notary_file")"; fi
    fi
    for file in "$test_dmg" "$test_zip" "$signed_dmg" "$signed_zip" "$apple_dmg" "$final_dmg" "$final_zip"; do
      if [ -f "$file" ]; then echo "${file#"$release"/}: $(stat -f %z "$file") bytes, sha256 $(sha256 "$file")"; fi
    done
  } | tee "$release/mac-build.txt"
}

# -------------------------------------------------------------------------------------------------
build() {
  need_mac
  npm run notices
  npm run build
  mkdir -p "$release"
  rm -f "$test_dmg" "$test_zip" "$signed_dmg" "$signed_zip" "$apple_dmg" "$final_dmg" "$final_zip" "$notary_file" "$state_file"
  git rev-parse HEAD > "$built_file" 2>/dev/null || echo unknown > "$built_file"

  # What differs between the two kinds of build goes into a small settings file on top of
  # electron-builder.yml (true and false must reach electron-builder as such, not as words). Apple's
  # check is never left to electron-builder: it would wait for Apple inside the build, in silence.
  local kind settings
  if [ -n "${CSC_LINK:-}" ]; then
    kind="signed"
    # shellcheck disable=SC2016
    settings='"mac": { "notarize": false, "artifactName": "Garnet-PDF-${version}-mac-signed-not-notarised.${ext}" }, "dmg": { "sign": true }'
  else
    kind="test"
    # No certificate: sign locally, and leave out the hardened runtime (without a team it refuses
    # the app's own frameworks).
    # shellcheck disable=SC2016
    settings='"mac": { "identity": "-", "hardenedRuntime": false, "notarize": false, "artifactName": "Garnet-PDF-${version}-mac-unsigned-test.${ext}" }'
  fi
  printf '{ "extends": "electron-builder.yml", %s }\n' "$settings" > "$release/mac-config.json"
  if [ "$kind" = "signed" ]; then
    echo "Building the Mac download: signed with the Developer ID certificate"
  else
    echo "Building the Mac download: a test build with a local signature (no certificate is set)"
  fi
  # The packaging tool runs with its own view of the settings (the later stages keep theirs): it
  # never sees Apple's key, and a test build never picks up a certificate from this Mac by accident.
  (
    unset APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID
    if [ "$kind" = "test" ]; then
      export CSC_IDENTITY_AUTO_DISCOVERY=false
      unset CSC_LINK CSC_KEY_PASSWORD CSC_NAME
    fi
    npx electron-builder --config "$release/mac-config.json" --mac dmg zip --universal --publish never
  )

  local dmg zip
  if [ "$kind" = "signed" ]; then dmg="$signed_dmg" zip="$signed_zip"; else dmg="$test_dmg" zip="$test_zip"; fi
  [ -d "$app" ] || die "The app was not built: $app"
  [ -f "$dmg" ] || die "The disk image was not built: $dmg"
  [ -f "$zip" ] || die "The zip was not built: $zip"

  # The signature must hold for every part of the app. For a signed build this stops the script; for
  # a test build it is reported and the files are kept, so that the cause can be looked at.
  if ! codesign --verify --deep --strict --verbose=2 "$app"; then
    [ "$kind" = "test" ] || die "The signature of the app does not verify."
    echo "WARNING: the local signature does not verify for every part of the app." >&2
  fi
  if [ "$kind" = "signed" ]; then
    codesign --verify --verbose=2 "$dmg" || die "The signature of the disk image does not verify."
    # The zip is what goes to Apple first: it is packed again the way Apple says to pack an app.
    rm -f "$zip"
    ditto -c -k --sequesterRsrc --keepParent "$app" "$zip"
  fi
  set_state "$kind"
  describe
}

# -------------------------------------------------------------------------------------------------
submit() {
  need_mac
  case "$(state)" in
    signed) ;;
    sent | sent-dmg)
      echo "Already sent to Apple: submission $(json_field id < "$notary_file")."
      return 0
      ;;
    test) die "This is a test build without Apple's signature: Apple cannot check it." ;;
    *) die "Nothing to send: build with the certificate first (state: $(state))." ;;
  esac
  [ -f "$signed_zip" ] || die "The signed app is not there: $signed_zip"
  if [ -z "${APPLE_API_KEY:-}" ]; then
    echo "Signed, and no Apple key is set here: nothing was sent to Apple. Set APPLE_API_KEY, APPLE_API_KEY_ID and APPLE_API_ISSUER and run this stage again."
    return 0
  fi
  apple_key
  echo "Sending the app ($(basename "$signed_zip")) to Apple (the upload takes a minute or two; this does not wait for the answer)"
  send_to_apple app "$signed_zip"
  set_state sent
  echo "Apple's answer can be asked for at any time: bash scripts/dist-mac.sh wait"
}

# -------------------------------------------------------------------------------------------------
# Asks Apple about the file of one round ("app" or "dmg") until Apple answers or the time is up.
# Returns 0 when Apple accepted it, 75 when Apple is still working on it, 1 when Apple refused it or
# could not be asked.
ask_apple() {
  local round="$1" what="$2" deadline="$3" minutes="$4" id poll asked=0 answered="" info status errors why kept
  id="$(json_field "$round.id" < "$notary_file")"
  [ -n "$id" ] || die "No submission id for $what in $notary_file"
  poll="${GARNET_NOTARY_POLL_SECONDS:-60}"
  errors="$(mktemp)"
  echo "Asking Apple about $what (submission $id), once every $poll seconds, until $minutes minutes have passed"
  while :; do
    # Only what Apple's tool writes as its answer is read as the answer. What it writes besides (a
    # warning, or why there was no answer) is shown on lines of its own.
    info="$(notary info "$id" --output-format json 2>"$errors")" || true
    status="$(printf '%s' "$info" | json_field status)"
    asked=$((asked + 1))
    if [ -n "$status" ]; then
      answered="yes"
      echo "$(date -u +%H:%M:%S) UTC, question $asked, Apple says: $status ($what, submission $id)"
      if [ -s "$errors" ]; then sed 's/^/  (Apple'\''s tool also wrote) /' "$errors"; fi
    else
      why="$(head -1 "$errors" | cut -c1-200)"
      if [ -z "$why" ]; then why="$(printf '%s' "$info" | head -1 | cut -c1-200)"; fi
      echo "$(date -u +%H:%M:%S) UTC, question $asked, no answer from Apple: $why"
    fi
    case "$status" in
      Accepted)
        rm -f "$errors"
        echo "Apple accepted $what."
        return 0
        ;;
      Invalid | Rejected)
        rm -f "$errors"
        set_state refused
        echo "Apple refused $what. What Apple found:"
        notary log "$id" || true
        return 1
        ;;
    esac
    if [ "$(date +%s)" -ge "$deadline" ]; then break; fi
    sleep "$poll"
  done
  rm -f "$errors"
  if [ "$round" = "dmg" ]; then
    kept="the signed files, the disk image made around the app with its ticket ($apple_dir) and the submission id ($id) are kept"
  else
    kept="the signed files and the submission id ($id) are kept"
  fi
  if [ -z "$answered" ]; then
    echo "Apple could not be asked in $minutes minutes (the key, or the connection). Nothing is lost: $kept."
    echo "Put that right, then: bash scripts/dist-mac.sh wait"
    return 1
  fi
  echo "Apple is still working on it after $minutes minutes. Nothing is wrong and nothing is lost: $kept."
  echo "Ask again later (bash scripts/dist-mac.sh wait), then run the finish stage."
  return "$STILL_WAITING"
}

# Apple has accepted the app. Its ticket goes onto that very app, the disk image is made again around
# it, under the download's name (in a folder of its own), signed, and sent to Apple in turn.
send_disk_image() {
  local sent work bundle shown
  [ -f "$signed_zip" ] || die "The app that was sent to Apple is not there: $signed_zip"
  sent="$(json_field app.sha256 < "$notary_file")"
  [ -n "$sent" ] || die "The record of what was sent to Apple is not there: $notary_file"
  [ "$(sha256 "$signed_zip")" = "$sent" ] || die "This is not the app that was sent to Apple (the checksum of $(basename "$signed_zip") differs from the one in $notary_file)."
  # (Every step here ends the script with 1 when it fails: the exit code 75 says "still waiting".)
  work="$(mktemp -d)"
  ditto -x -k "$signed_zip" "$work" || die "The app could not be taken out of $(basename "$signed_zip")."
  bundle="$work/Garnet PDF.app"
  [ -d "$bundle" ] || die "The zip holds no Garnet PDF.app."
  codesign --verify --deep --strict "$bundle" || die "The signature of the app does not verify."
  echo "Attaching Apple's ticket to the app"
  xcrun stapler staple "$bundle" || die "Apple's ticket could not be attached to the app."
  xcrun stapler validate "$bundle" || die "Apple's ticket on the app does not validate."

  echo "Making the disk image again around the app with Apple's ticket: $(basename "$apple_dmg"), signed under that name"
  # shellcheck disable=SC2016
  printf '{ "extends": "electron-builder.yml", "directories": { "output": "%s" }, %s }\n' "$apple_dir" \
    '"mac": { "notarize": false, "artifactName": "Garnet-PDF-${version}-mac.${ext}" }, "dmg": { "sign": true }' > "$release/mac-dmg-config.json"
  rm -f "$apple_dmg"
  (
    unset APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID
    npx electron-builder --config "$release/mac-dmg-config.json" --mac dmg --universal --prepackaged "$bundle" --publish never
  ) || die "The disk image could not be made around the app."
  [ -f "$apple_dmg" ] || die "The disk image was not made: $apple_dmg"
  codesign --verify --verbose=2 "$apple_dmg" || die "The signature of the new disk image does not verify."
  # A disk image is signed under its file name. The release check reads that name to tell an older
  # disk image under a new name from the real one.
  shown="$(codesign --display --verbose=2 "$apple_dmg" 2>&1)" || die "The signature of the new disk image cannot be read."
  printf '%s\n' "$shown" | grep -Fx "Identifier=Garnet-PDF-$version-mac" >/dev/null || die "The new disk image was not signed under the download's name (Garnet-PDF-$version-mac): $shown"
  open_disk_image "$apple_dmg"
  xcrun stapler validate "$mounted/Garnet PDF.app" >/dev/null || die "The app in the new disk image carries no ticket from Apple."
  close_disk_image
  echo "Sending the disk image ($(basename "$apple_dmg")) to Apple (this does not wait for the answer)"
  send_to_apple dmg "$apple_dmg"
  set_state sent-dmg
}

wait_for_apple() {
  need_mac
  local minutes="${1:-20}" deadline code=0
  case "$(state)" in
    accepted | final)
      echo "Apple accepted this build already."
      return 0
      ;;
    sent | sent-dmg) ;;
    *) die "Nothing was sent to Apple (state: $(state))." ;;
  esac
  [ -f "$notary_file" ] || die "The submission id is not there: $notary_file"
  if [ "$(state)" = "sent" ] && [ -z "${CSC_LINK:-}" ]; then
    die "Once Apple has accepted the app, the disk image is made again around it and signed: set CSC_LINK and CSC_KEY_PASSWORD as for the build. Nothing was asked and nothing is lost."
  fi
  apple_key
  deadline=$(($(date +%s) + minutes * 60))
  if [ "$(state)" = "sent" ]; then
    ask_apple app "the app" "$deadline" "$minutes" || code=$?
    [ "$code" = 0 ] || return "$code"
    send_disk_image
  fi
  ask_apple dmg "the disk image" "$deadline" "$minutes" || code=$?
  [ "$code" = 0 ] || return "$code"
  set_state accepted
  echo "Apple accepted the app and the disk image made around it."
}

# -------------------------------------------------------------------------------------------------
finish() {
  need_mac
  local dry=""
  if [ "${1:-}" = "--dry-run" ]; then dry="yes"; fi
  local dmg
  if [ -n "$dry" ]; then
    case "$(state)" in
      test) dmg="$test_dmg" ;;
      *) die "The dry run is for a test build (state: $(state))." ;;
    esac
    echo "Dry run of the finish stage on a test build: everything but Apple's part, and no file gets a final name."
  else
    case "$(state)" in
      accepted) dmg="$apple_dmg" ;;
      final)
        echo "This build is finished already: $(basename "$final_dmg"), $(basename "$final_zip")."
        return 0
        ;;
      *) die "The finish stage needs Apple's acceptance first (state: $(state)). Run: bash scripts/dist-mac.sh wait" ;;
    esac
  fi
  [ -f "$dmg" ] || die "The disk image is not there: $dmg"

  local work bundle new_zip
  work="$(mktemp -d)"
  new_zip="$work/app.zip"
  if [ -z "$dry" ]; then
    # The ticket goes onto the very file Apple checked, and onto no other.
    if xcrun stapler validate "$dmg" >/dev/null 2>&1; then
      echo "(the disk image carries Apple's ticket already)"
    else
      local sent
      sent="$(json_field dmg.sha256 < "$notary_file" 2>/dev/null || true)"
      [ -n "$sent" ] || die "The record of what was sent to Apple is not there: $notary_file"
      [ "$(sha256 "$dmg")" = "$sent" ] || die "This is not the disk image that was sent to Apple (its checksum differs from the one in $notary_file)."
    fi
    echo "Attaching Apple's ticket to the disk image"
    xcrun stapler staple "$dmg"
  else
    echo "(dry run: Apple's ticket would be attached to $(basename "$dmg") here)"
  fi

  # The app as people get it, in the disk image: it must carry Apple's ticket itself, and the zip is
  # made from it, the way Apple says to pack an app.
  open_disk_image "$dmg"
  bundle="$mounted/Garnet PDF.app"
  [ -d "$bundle" ] || die "The disk image holds no Garnet PDF.app."
  codesign --verify --deep --strict "$bundle" || die "The signature of the app in the disk image does not verify."
  if [ -z "$dry" ]; then
    xcrun stapler validate "$bundle" || die "The app in the disk image carries no ticket of its own from Apple."
  fi
  ditto -c -k --sequesterRsrc --keepParent "$bundle" "$new_zip"
  close_disk_image
  ditto -x -k "$new_zip" "$work/check"
  codesign --verify --deep --strict "$work/check/Garnet PDF.app" || die "The app in the new zip is damaged."

  if [ -n "$dry" ]; then
    echo "(dry run: the zip was made from the app in the disk image and the app in it is whole; $(basename "$dmg") keeps its test name)"
    echo "Dry run passed."
    return 0
  fi

  # Checked before anything gets its final name: the tickets are attached and Gatekeeper accepts.
  xcrun stapler validate "$dmg"
  xcrun stapler validate "$work/check/Garnet PDF.app"
  local verdict
  verdict="$(spctl -a -vv -t open --context context:primary-signature "$dmg" 2>&1)" || die "Gatekeeper refuses the disk image: $verdict"
  echo "$verdict"
  printf '%s' "$verdict" | grep -q "Notarized Developer ID" || die "Gatekeeper does not see Apple's check on the disk image: $verdict"
  verdict="$(spctl -a -vv "$work/check/Garnet PDF.app" 2>&1)" || die "Gatekeeper refuses the app: $verdict"
  echo "$verdict"
  printf '%s' "$verdict" | grep -q "Notarized Developer ID" || die "Gatekeeper does not see Apple's check on the app: $verdict"

  mv "$dmg" "$final_dmg"
  mv "$new_zip" "$final_zip"
  # The signed files that came before are not the download: only the finished files are left.
  rm -f "$signed_dmg" "$signed_zip"
  set_state final
  echo "Finished: $(basename "$final_dmg") and $(basename "$final_zip") are signed and checked by Apple, and they and the app in them carry Apple's ticket."
  describe
}

# -------------------------------------------------------------------------------------------------
case "$stage" in
  build) build ;;
  submit) submit ;;
  wait) wait_for_apple "${2:-20}" ;;
  finish) finish "${2:-}" ;;
  status)
    echo "state: $(state)"
    if [ -f "$release/mac-build.txt" ]; then cat "$release/mac-build.txt"; fi
    ;;
  dmg)
    for file in "$final_dmg" "$signed_dmg" "$test_dmg"; do
      if [ -f "$file" ]; then
        echo "$file"
        exit 0
      fi
    done
    die "No disk image in $release."
    ;;
  all)
    build
    if [ "$(state)" = "signed" ]; then submit; fi
    if [ "$(state)" = "sent" ]; then
      wait_for_apple "${NOTARY_WAIT_MINUTES:-20}"
      finish
    fi
    ;;
  *) die "usage: dist-mac.sh [build | submit | wait [minutes] | finish [--dry-run] | status | dmg]" ;;
esac
