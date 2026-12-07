# Assembling a video

Run every command inside the project folder, `videos/<slug>/`. Every path below is relative to it. Take each number
from `project.json`: shot seconds, beat seconds (a beat starts where the one before it ends), and the size for the
aspect. The example is a 15 s video at 9:16 with four shots and one beat per shot. Shots start at 0, 3, 7 and 12 s.

| Aspect | Size | Caption size | Caption margin |
|---|---|---|---|
| 9:16 | 1080x1920 | 76 | 620 |
| 16:9 | 1920x1080 | 64 | 90 |
| 1:1 | 1080x1080 | 64 | 140 |
| 4:5 | 1080x1350 | 64 | 170 |

## 1. Cut each shot to its length at one size and frame rate

Every cut ends with the same `setparams` colour tags. Clips from different sources carry different tags, and a join
that mixes them breaks filters run on it later.

A generated clip fills the frame. `-an` drops its sound, because the voiceover is laid on later.

```sh
mkdir -p cut renders qa
ffmpeg -y -v error -i takes/s1-a.mp4 -t 3 -an -vf "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,format=yuv420p,setsar=1,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709" -c:v libx264 -preset medium -crf 18 cut/s1.mp4
ffmpeg -y -v error -i takes/s2-a.mp4 -t 4 -an -vf "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,format=yuv420p,setsar=1,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709" -c:v libx264 -preset medium -crf 18 cut/s2.mp4
```

A screen recording fits whole on a dark fill. `-ss` picks where it starts. When only part of the screen matters, put
`crop=w:h:x:y` first in the filter.

```sh
ffmpeg -y -v error -ss 2 -i screen/app.mov -t 5 -an -vf "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=0x111111,fps=30,format=yuv420p,setsar=1,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709" -c:v libx264 -preset medium -crf 18 cut/s3.mp4
```

A still, such as a screenshot or a logo card, gets a slow push-in. `d` and `-frames:v` are the seconds times 30.

```sh
ffmpeg -y -v error -i stills/s4.png -vf "scale=2160:3840:force_original_aspect_ratio=increase,crop=2160:3840,zoompan=z='min(zoom+0.0006,1.06)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=90:s=1080x1920:fps=30,format=yuv420p,setsar=1,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709" -frames:v 90 -c:v libx264 -preset medium -crf 18 cut/s4.mp4
```

A HyperFrames card is an mp4 already. Cut it like a generated clip.

## 2. Join the shots

The cuts share one codec, size and frame rate, so the join copies them without encoding again.

```sh
printf "file '%s.mp4'\n" s1 s2 s3 s4 > cut/list.txt
ffmpeg -y -v error -f concat -safe 0 -i cut/list.txt -c copy renders/picture.mp4
```

## 3. Lay the voiceover on the timeline

Give one input per beat and delay each to its beat's start in milliseconds. `atrim` ends the track at the video's
length.

```sh
ffmpeg -y -v error -i audio/b1.mp3 -i audio/b2.mp3 -i audio/b3.mp3 -i audio/b4.mp3 -filter_complex "[0:a]adelay=0:all=1[a0];[1:a]adelay=3000:all=1[a1];[2:a]adelay=7000:all=1[a2];[3:a]adelay=12000:all=1[a3];[a0][a1][a2][a3]amix=inputs=4:normalize=0,apad,atrim=end=15[vo]" -map "[vo]" -ar 48000 -ac 2 audio/vo.wav
```

A shot where the creator talks on camera keeps its own sound. Cut that sound with `-vn` in place of `-an`, then add
it as one more input, delayed to the shot's start:
`ffmpeg -y -v error -i takes/s1-a.mp4 -t 3 -vn audio/s1.wav`.

## 4. Duck the music under the voice

Use music only when the person gave you a file they may use. The voice drives the compressor, so the music dips while
someone speaks. The music fades out over the last 1.5 s.

```sh
ffmpeg -y -v error -i audio/vo.wav -stream_loop -1 -i audio/music.mp3 -filter_complex "[0:a]asplit=2[vo][key];[1:a]volume=0.3,atrim=end=15,afade=t=out:st=13.5:d=1.5[bed];[bed][key]sidechaincompress=threshold=0.02:ratio=8:attack=20:release=400[ducked];[vo][ducked]amix=inputs=2:normalize=0[mix]" -map "[mix]" -ar 48000 -ac 2 audio/mix.wav
```

With no music, copy `audio/vo.wav` to `audio/mix.wav`.

## 5. Write the captions

Split each beat's line into groups of two to four words. Share the beat's audio length across its groups by their
character counts, starting at the beat's start. Write them to `captions.ass`. Set `PlayResX` and `PlayResY` to the
video's size. Put the table's caption size in the style's `Fontsize` and its margin in `MarginV`, the distance from the
bottom. Times are `h:mm:ss.cc`.

```text
[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,Arial,76,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,7,0,2,90,90,620,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.10,0:00:01.40,Cap,,0,0,0,,I lost a whole
Dialogue: 0,0:00:01.40,0:00:02.60,Cap,,0,0,0,,Sunday to invoices.
```

Burn them in only when `ffmpeg -hide_banner -filters` lists `subtitles`. The plain Homebrew `ffmpeg` lacks it, and
`ffmpeg-full` has it. Otherwise put the captions on with HyperFrames, below.

## 6. Make the final file

This joins picture and sound, burns the captions, and brings the loudness to about -14 LUFS.

```sh
ffmpeg -y -v error -i renders/picture.mp4 -i audio/mix.wav -map 0:v -map 1:a -vf "subtitles=captions.ass" -c:v libx264 -preset medium -crf 18 -af "loudnorm=I=-14:TP=-1.5:LRA=11" -ar 48000 -c:a aac -b:a 192k -shortest -movflags +faststart renders/final-9x16.mp4
```

Without burned captions, drop `-vf "subtitles=captions.ass"` and use `-c:v copy` in place of the three `libx264`
settings. Then take a poster frame from inside the hook:

```sh
ffmpeg -y -v error -ss 1 -i renders/final-9x16.mp4 -frames:v 1 -q:v 2 renders/poster.jpg
```

## Designed cards and kinetic captions with HyperFrames

HyperFrames turns an HTML page into video. Use it for a title or end card with the logo and the call to action, for
captions that move, and for captions when `subtitles` is missing. It needs Node 22.19 or later, Chrome and ffmpeg.
`npx hyperframes@0.10.4 doctor` says what is missing. `npx hyperframes@0.10.4 browser ensure` finds Chrome or downloads
it, so ask before running it on the person's computer.

```sh
HYPERFRAMES_SKIP_SKILLS=1 npx hyperframes@0.10.4 init cards --resolution portrait
cd cards
npx hyperframes@0.10.4 check --json
npx hyperframes@0.10.4 snapshot
npx hyperframes@0.10.4 render --quality delivery -o ../takes/s4-card.mp4
```

- `--resolution` is `portrait` for 9:16, `landscape` for 16:9 and `square` for 1:1. For 4:5, set the root's
  `data-width` and `data-height` to 1080 and 1350.
- Edit `index.html`. Every timed element has `class="clip"`, `data-start` and `data-duration` in seconds. The root's
  `data-duration` is the card's length. Keep text inside the middle 80 percent of the frame.
- Fix every error `check` reports. Open the PNGs `snapshot` writes and look at them before you render.
- For captions over the whole video, copy `renders/picture.mp4` and `audio/mix.wav` into the project's `assets/`. Add
  one muted `<video>` and one `<audio id="mix">`, both spanning the video, and one timed element per caption group.
  Render it, then run step 6 on the render with `-c:v copy` and no `-vf`.

## Check before you attach

Run all four. Fix what fails, then check again.

```sh
ffprobe -v error -show_entries format=duration:stream=codec_type,codec_name,width,height,r_frame_rate -of compact renders/final-9x16.mp4
ffmpeg -y -v error -i renders/final-9x16.mp4 -vf "fps=1/1.5,scale=270:-2,tile=5x2" -frames:v 1 qa/contact.jpg
ffmpeg -hide_banner -nostats -i renders/final-9x16.mp4 -af ebur128=peak=true -f null - 2>&1 | grep -E "^ +(I|Peak):"
ffmpeg -hide_banner -nostats -i renders/final-9x16.mp4 -vf blackdetect=d=0.3:pix_th=0.1 -af silencedetect=n=-45dB:d=1 -f null - 2>&1 | grep -E "black_start|silence_start"
```

1. `ffprobe` shows one h264 stream at the planned size and 30/1, one aac stream, and a duration within 0.2 s of the
   plan.
2. Open `qa/contact.jpg` and look at it. It holds one frame every 1.5 s, so for a 30 s video use `fps=1/3`. Every shot
   shows what its still promised. Check for warped hands and faces, garbled text, a wrong product, and captions that
   leave the frame or sit under the platform's buttons.
3. Integrated loudness is between -15 and -13 LUFS, and the true peak is at or under -1 dBTP.
4. The last command prints nothing. A line means a black stretch over 0.3 s or a silence over 1 s that the plan must
   explain.
5. The file is under 100 MB, the most `attach_file` takes. If it is over, encode again with `-crf 23`.
