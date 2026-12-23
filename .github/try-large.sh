#!/bin/bash
# Throwaway: which sizes Apple's encoder takes with the steps' own arguments, and what it says of one it refuses.
F=$GITHUB_WORKSPACE/apps/desktop/dist/ffmpeg/ffmpeg
P=$GITHUB_WORKSPACE/apps/desktop/dist/ffmpeg/ffprobe
sysctl -n hw.memsize
for size in 16x16 64x64 4096x2304 5120x2880 7680x4320 8192x4320 8192x8192 10240x5760; do
  s=$(date +%s)
  timeout_s=120
  perl -e 'alarm shift; exec @ARGV' $timeout_s "$F" -hide_banner -loglevel error -y -f lavfi -i "testsrc2=s=$size:r=25" -frames:v 5 -c:v h264_videotoolbox -allow_sw 1 -qmax 32 -pix_fmt yuv420p out.mp4 2> err.log
  echo "== $size: exit $?, $(( $(date +%s) - s )) s, $("$P" -v error -count_frames -select_streams v -show_entries stream=codec_name,width,height,level,nb_read_frames -of csv=p=0 out.mp4 2>&1 | head -1)"
  sed 's/^/   /' err.log | cut -c1-230 | head -9
  rm -f out.mp4
done
exit 0
