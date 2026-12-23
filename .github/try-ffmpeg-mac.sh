#!/bin/bash
# Throwaway: what the compiled FFmpeg can do on this Mac.
set -u
here=$PWD
dist=$here/apps/desktop/dist
F=$TOOLS/ffmpeg
P=$TOOLS/ffprobe
echo "tools: $TOOLS"
out=$RUNNER_TEMP/tried
mkdir -p "$out"
cd "$out"
say() { echo; echo "=== $*"; }

say machine
sw_vers; xcodebuild -version; xcrun --show-sdk-version; sysctl -n machdep.cpu.brand_string hw.ncpu hw.memsize

say files
ls -l "$dist" "$dist/ffmpeg" "$dist"/*.tar
find "$dist/ffmpeg/licences" -type f
tar -tf "$dist"/ffmpeg-*-macos-source.tar
cp "$dist/ffmpeg/licences/README" README.txt; cat README.txt
gzip -9 -c "$F" | wc -c; gzip -9 -c "$P" | wc -c

say links
for b in "$F" "$P"; do otool -L "$b"; vtool -show-build "$b"; codesign -dv "$b" 2>&1; done
otool -l "$F" | grep -A2 LC_LOAD_WEAK_DYLIB
cp "$F" stripped && strip stripped && ls -l stripped && rm stripped

say gatekeeper
spctl --status 2>&1
cp "$F" quarantined; chmod u+w quarantined; xattr -w com.apple.quarantine "0083;00000000;Safari;" quarantined
./quarantined -version > quarantined.log 2>&1; echo "a quarantined copy: exit $?"; head -1 quarantined.log; rm -f quarantined

say version
"$F" -version; "$F" -L | head -20
for l in encoders decoders filters muxers demuxers protocols devices hwaccels bsfs; do "$F" -hide_banner -$l > "list-$l.txt" 2>&1; wc -l "list-$l.txt"; done

say videotoolbox options
"$F" -hide_banner -h encoder=h264_videotoolbox

pic='testsrc2=s=1280x720:r=24,format=yuv420p'
try() {
  local name=$1; shift
  echo "--- $name: $*"
  local t0=$(date +%s)
  "$F" -hide_banner -loglevel verbose -y -filter_complex "$pic" -frames:v 48 "$@" -flags +global_header "$name.mp4" > "$name.log" 2>&1
  local code=$?
  echo "exit $code, $(( $(date +%s) - t0 )) s"
  if [ $code = 0 ]; then
    "$P" -v error -show_entries stream=codec_name,profile,width,height,nb_frames,duration,bit_rate -of compact "$name.mp4"
    ls -l "$name.mp4" | awk '{print $5 " bytes"}'
  fi
  grep -i -e videotoolbox -e error -e 'compression session' "$name.log" | head -8
}
say encoders
try vt-as-today -c:v h264_videotoolbox -q:v 65 -pix_fmt yuv420p
try vt-allow-sw -c:v h264_videotoolbox -allow_sw 1 -q:v 65 -pix_fmt yuv420p
try vt-require-sw -c:v h264_videotoolbox -require_sw 1 -q:v 65 -pix_fmt yuv420p
try vt-allow-sw-bitrate -c:v h264_videotoolbox -allow_sw 1 -b:v 8M -pix_fmt yuv420p
try vt-allow-sw-nothing -c:v h264_videotoolbox -allow_sw 1 -pix_fmt yuv420p
try vt-require-sw-bitrate -c:v h264_videotoolbox -require_sw 1 -b:v 8M -pix_fmt yuv420p
try hevc-allow-sw -c:v hevc_videotoolbox -allow_sw 1 -q:v 65 -pix_fmt yuv420p
try svtav1 -c:v libsvtav1 -preset 8 -crf 20 -pix_fmt yuv420p
try vp9 -c:v libvpx-vp9 -crf 32 -b:v 0 -pix_fmt yuv420p -deadline realtime -cpu-used 6 -row-mt 1 -tile-columns 6
try vp9-10bit -c:v libvpx-vp9 -crf 32 -b:v 0 -pix_fmt yuv420p10le -deadline realtime -cpu-used 6 -row-mt 1
for q in 20 50 65 80; do try "vt-sw-q$q" -c:v h264_videotoolbox -allow_sw 1 -q:v $q -pix_fmt yuv420p; done

say system_profiler
system_profiler SPDisplaysDataType | head -20

say captions
srt() { printf '1\n00:00:00,000 --> 00:00:02,000\n%s\n' "$2" > "$1.srt"; }
srt one '你好世界字幕'
srt two '春夏秋冬风雪'
srt mixed '第一场 Scene 1：“雨夜”，她说——走吧！'
srt other '繁體字幕 日本語字幕 한국어 자막'
style="Fontsize=12.672,MarginV=23,Alignment=2,Bold=1,Outline=1,Shadow=0.5"
for c in one two mixed other; do
  "$F" -hide_banner -loglevel verbose -y -f lavfi -i "color=c=navy:s=1280x720:r=24" -vf "subtitles=filename=$c.srt:force_style='$style'" -frames:v 1 "caption-$c.png" > "caption-$c.log" 2>&1
  echo "$c: exit $?"; grep -i -e fontselect -e glyph -e 'font provider' -e 'opening font' "caption-$c.log"
done
"$F" -hide_banner -loglevel error -y -f lavfi -i "color=c=navy:s=1280x720:r=24" -frames:v 1 caption-none.png
for s in "Fontname=Hiragino Sans GB" "Fontname=PingFang SC" "Bold=0"; do
  n=$(echo "$s" | tr -dc 'A-Za-z0-9')
  "$F" -hide_banner -loglevel verbose -y -f lavfi -i "color=c=navy:s=1280x720:r=24" -vf "subtitles=filename=mixed.srt:force_style='$style,$s'" -frames:v 1 "caption-$n.png" > "caption-$n.log" 2>&1
  echo "$s: exit $?"; grep -i -e fontselect -e glyph -e 'opening font' "caption-$n.log"
done
ls -l /System/Library/Fonts | grep -i -e pingfang -e hiragino -e heiti; ls -lR /System/Library/PrivateFrameworks/FontServices.framework/Resources/Reserved 2>/dev/null | head
ls -l /usr/lib/libhvf* 2>&1

say the rest
"$F" -hide_banner -loglevel error -y -f lavfi -i "testsrc2=s=320x180:r=24" -vf "zscale=640:360,drawtext=text='ok':fontfile=/System/Library/Fonts/Helvetica.ttc:fontsize=40" -frames:v 1 zscale-drawtext.png; echo "zscale and drawtext: exit $?"
"$F" -hide_banner -loglevel error -y -f lavfi -i "sine=d=1" -c:a libopus opus.webm; echo "opus: exit $?"
"$F" -hide_banner -loglevel error -y -f lavfi -i "sine=d=1" -c:a aac aac.m4a; echo "aac: exit $?"
"$F" -hide_banner -loglevel error -y -i svtav1.mp4 -f null -; echo "av1 read back: exit $?"
"$F" -hide_banner -loglevel verbose -y -i svtav1.mp4 -f null - 2>&1 | grep -i 'dav1d\|av1 (' | head -3
"$F" -hide_banner -loglevel error -y -i https://example.com/a.mp4 -f null - ; echo "network: exit $?"
exit 0
