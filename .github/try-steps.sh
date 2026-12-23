#!/bin/bash
# Throwaway: what Apple's H.264 encoder writes for the video steps, where the arguments must hold with and without the
# encoder chip, so -q:v is out. Alone, and with a rate from the size and frame rate. Homebrew's FFmpeg has libvmaf.
set -u
out=$RUNNER_TEMP/steps; mkdir -p "$out"; cd "$out"
F=$(brew --prefix)/bin/ffmpeg; P=$(brew --prefix)/bin/ffprobe
sw_vers -productVersion; "$F" -version | head -1
xiph=https://media.xiph.org/video/derf/y4m
photo=$(find "/System/Library/Desktop Pictures" -type f \( -iname '*.heic' -o -iname '*.jpg' \) -size +1500k 2>/dev/null | head -1)
echo "photo: ${photo:-none}"
sips -s format png --resampleWidth 4800 "$photo" --out photo.png > /dev/null 2>&1
frames=100
# A slow pan over a still; people walking close by; a crowd running, every other frame of 50, so it moves twice as far.
"$F" -v error -y -loop 1 -framerate 24 -i photo.png -vf "scale=2240:1260:force_original_aspect_ratio=increase,crop=1920:1080:x='(iw-ow)*n/$frames':y='(ih-oh)*n/$frames',format=yuv420p" -frames:v $frames -c:v ffv1 -level 3 -slices 16 pan.mkv
"$F" -v error -y -i $xiph/pedestrian_area_1080p25.y4m -frames:v $frames -c:v ffv1 -level 3 -slices 16 walk.mkv
"$F" -v error -y -i $xiph/crowd_run_1080p50.y4m -vf "select='not(mod(n,2))',setpts=N/25/TB" -r 25 -frames:v $frames -c:v ffv1 -level 3 -slices 16 run.mkv
ls -l ./*.mkv

for height in 480 720 1080; do
  for clip in pan walk run; do
    "$F" -v error -y -i $clip.mkv -vf "scale=-2:$height:flags=lanczos,format=yuv420p" -c:v ffv1 -level 3 -slices 16 src.mkv || { echo "no source"; continue; }
    IFS=, read -r w h fps <<<"$("$P" -v error -select_streams v -show_entries stream=width,height,avg_frame_rate -of csv=p=0 src.mkv)"
    fps=${fps%/1}; px=$((w * h * fps))
    echo; echo "=== $clip ${w}x$h at $fps"
    printf '%-24s %8s %7s %7s %7s %7s %5s\n' encoder kbit/s vmaf min psnr ssim s
    one() {
      local name=$1; shift
      local t0; t0=$(perl -MTime::HiRes=time -e 'print time')
      if ! "$F" -hide_banner -loglevel info -nostats -y -i src.mkv "$@" -pix_fmt yuv420p enc.mp4 > enc.log 2>&1; then
        printf '%-24s failed: %s\n' "$name" "$(grep -i -e error -e 'not support' enc.log | head -2 | cut -c1-150 | tr '\n' ' ')"; return
      fi
      local took; took=$(perl -MTime::HiRes=time -e "printf '%.1f', time - $t0")
      "$F" -hide_banner -nostats -i enc.mp4 -i src.mkv -lavfi "[0:v]settb=1/$fps,setpts=N,split=3[a][b][c];[1:v]settb=1/$fps,setpts=N,split=3[d][e][f];[a][d]ssim;[b][e]psnr;[c][f]libvmaf=n_threads=3:log_fmt=json:log_path=vmaf.json" -f null - > cmp.log 2>&1
      printf '%-24s %8s %7s %7s %7s %7s %s\n' "$name" \
        "$(( $("$P" -v error -select_streams v -show_entries stream=bit_rate -of csv=p=0 enc.mp4 | tr -dc 0-9) / 1000 ))" \
        "$(python3 -c "import json; v=json.load(open('vmaf.json'))['pooled_metrics']['vmaf']; print('%.2f %7.2f' % (v['mean'], v['min']))")" \
        "$(sed -nE 's/.*PSNR .*average:([0-9.]+|inf).*/\1/p' cmp.log | head -1)" "$(sed -nE 's/.*SSIM .*All:([0-9.]+).*/\1/p' cmp.log | head -1)" "$took $(grep -i 'not support' enc.log | head -1 | sed -E 's/.*\] //')"
    }
    vt="-c:v h264_videotoolbox"
    one "libx264 crf18" -c:v libx264 -crf 18 -preset medium
    one "svtav1 crf24 p8" -c:v libsvtav1 -crf 24 -preset 8
    one "hardware q65" $vt -q:v 65
    for q in 20 23 26 29 32; do one "allow_sw qmax $q" $vt -allow_sw 1 -qmax $q; done
    for q in 23 26 29; do one "allow_sw 0.20 qmax $q" $vt -allow_sw 1 -b:v $((px * 20 / 100)) -qmax $q; done
    for b in 50 60 70 80 100; do one "allow_sw 0.$b" $vt -allow_sw 1 -b:v $((px * b / 100)); done
    for b in 40 50 60 70 80 100; do one "software 0.$b" $vt -require_sw 1 -b:v $((px * b / 100)); done
    one "software 0.60 qmax 26" $vt -require_sw 1 -b:v $((px * 60 / 100)) -qmax 26
  done
done
exit 0
