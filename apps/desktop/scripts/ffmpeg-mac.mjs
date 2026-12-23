// Compiles the FFmpeg that the macOS app brings along into dist/ffmpeg: ffmpeg, ffprobe and licences/. Nobody publishes a
// maintained LGPL build for macOS, and Homebrew's cannot draw captions, having no libass. On other systems this does
// nothing: there the app downloads the build that packages/kernel/src/runtimes.ts pins.
//
// The LGPL wants the source offered where the program is, so dist/ also gets a tar of every archive compiled here with
// this script, which the release puts beside the installers.
//
// Everything is pinned in this file, so its SHA-256 names the result, kept in ~/.cache/picreation/ffmpeg: only a change
// here compiles again. That takes Xcode's command line tools and
// `brew install autoconf automake cmake libtool meson ninja pkgconf`.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { availableParallelism, homedir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The version runtimes.ts pins for the other systems, which its test compares. */
const FFMPEG = '9.0.2'
/** The oldest macOS the app's Electron runs on. */
const MACOS = '13.0'
/** Fails the build on a function that MACOS lacks, which would otherwise crash there the first time it is called. */
const NO_NEWER = '-Werror=unguarded-availability-new'

const script = fileURLToPath(import.meta.url)
const dist = fileURLToPath(new URL('../dist', import.meta.url))
const cache = join(homedir(), '.cache', 'picreation', 'ffmpeg')
const work = join(cache, 'build')
const prefix = join(work, 'prefix')
const tarball = `ffmpeg-${FFMPEG}-macos-source`

const make = [
  ['make', `-j${availableParallelism()}`],
  ['make', 'install'],
]
const configure = (...options) => [['./configure', `--prefix=${prefix}`, '--disable-shared', '--enable-static', ...options], ...make]
const meson = (...options) => [
  ['meson', 'setup', 'build', `--prefix=${prefix}`, '--libdir=lib', '--default-library=static', '--buildtype=release', ...options],
  ['meson', 'install', '-C', 'build'],
]

/** What goes into FFmpeg, in the order it is compiled: releases of the projects themselves. */
const LIBRARIES = [
  {
    name: 'FreeType',
    version: '2.15.0',
    url: 'https://downloads.sourceforge.net/project/freetype/freetype2/2.15.0/freetype-2.15.0.tar.xz',
    // Published with a signature alone, by a key that is in none of the project's key lists; Homebrew has the same digest.
    sha256: '93cd47eb719c325107f2d3cf087d06299e944c3b48a40b55537302304dea1dd5',
    licence: 'FreeType License',
    texts: ['LICENSE.TXT', 'docs/FTL.TXT'],
    // It turns its driver for PingFang on by itself: macOS 15 and later ship that font in an outline format of Apple's.
    build: configure('--with-harfbuzz=no', '--with-png=no', '--with-brotli=no', '--with-bzip2=no', '--with-zlib=yes'),
  },
  {
    name: 'HarfBuzz',
    version: '15.2.0',
    url: 'https://github.com/harfbuzz/harfbuzz/releases/download/15.2.0/harfbuzz-15.2.0.tar.xz',
    // GitHub's digest of the release's file.
    sha256: 'e2ec49090744383cdbe7df808c1cedaafba06a97be8dc4211fe546ba585f12cb',
    licence: 'Old MIT',
    texts: ['COPYING', 'src/ms-use/COPYING'],
    build: meson(
      ...['-Dauto_features=disabled', '-Dfreetype=enabled', '-Dsubset=disabled', '-Draster=disabled', '-Dvector=disabled'],
      ...['-Dgpu=disabled', '-Dtests=disabled', '-Dutilities=disabled'],
    ),
  },
  {
    name: 'FriBidi',
    version: '1.0.18',
    url: 'https://github.com/fribidi/fribidi/releases/download/v1.0.18/fribidi-1.0.18.tar.xz',
    // GitHub's digest of the release's file.
    sha256: '1de5e8073d035388b71d0b2d452b1da1f8caeea8a7702997b401fe1b6250727f',
    licence: 'LGPL 2.1 or later',
    texts: ['COPYING'],
    build: meson('-Ddocs=false', '-Dbin=false', '-Dtests=false'),
  },
  {
    name: 'libass',
    version: '0.17.5',
    url: 'https://github.com/libass/libass/releases/download/0.17.5/libass-0.17.5.tar.xz',
    // GitHub's digest of the release's file.
    sha256: '2dca25c0e0c837ddf00b52011b3f82cac1e4ddd3ad018227806b0c2288864acc',
    licence: 'ISC',
    texts: ['COPYING'],
    build: configure('--disable-fontconfig', '--enable-coretext', '--disable-libunibreak'),
  },
  {
    name: 'libvpx',
    version: '1.17.0',
    url: 'https://github.com/webmproject/libvpx/archive/refs/tags/v1.17.0.tar.gz',
    // Published nowhere: the files are those of the tag on chromium.googlesource.com, by git's own hash of them.
    sha256: '1020f184046187baa2985dbde38e0691f49c44088bca7a1842b0236c6081dc0a',
    licence: 'BSD 3-Clause',
    texts: ['LICENSE', 'PATENTS'],
    build: configure(
      // Darwin 22 is macOS 13.
      ...['--target=arm64-darwin22-gcc', `--extra-cflags=${NO_NEWER}`, '--enable-vp9-highbitdepth'],
      ...['--disable-examples', '--disable-tools', '--disable-docs', '--disable-unit-tests'],
    ),
  },
  {
    name: 'Opus',
    version: '1.6.1',
    url: 'https://downloads.xiph.org/releases/opus/opus-1.6.1.tar.gz',
    // From SHA256SUMS.txt beside it.
    sha256: '6ffcb593207be92584df15b32466ed64bbec99109f007c82205f0194572411a1',
    licence: 'BSD 3-Clause',
    texts: ['COPYING'],
    build: configure('--disable-doc', '--disable-extra-programs'),
  },
  {
    name: 'SVT-AV1',
    version: '4.3.0',
    url: 'https://gitlab.com/AOMediaCodec/SVT-AV1/-/archive/v4.3.0/SVT-AV1-v4.3.0.tar.gz',
    // Published nowhere: the files are those of the tag, by git's own hash of them.
    sha256: '95ce8fc2381ba707e65ac8b9b2e165915bfbe9cd4d2f7b0f58d64ce31bd98f6d',
    licence: 'BSD 3-Clause Clear, with the Alliance for Open Media Patent License 1.0',
    texts: ['LICENSE.md', 'LICENSE-BSD2.md', 'PATENTS.md', 'third_party/fastfeat/LICENSE', 'third_party/safestringlib/LICENSE'],
    build: [
      [
        ...['cmake', '-S', '.', '-B', 'release', '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release', `-DCMAKE_C_FLAGS=${NO_NEWER}`],
        ...[`-DCMAKE_INSTALL_PREFIX=${prefix}`, '-DCMAKE_INSTALL_LIBDIR=lib', '-DBUILD_SHARED_LIBS=OFF', '-DBUILD_APPS=OFF'],
      ],
      ['cmake', '--build', 'release', '--target', 'install'],
    ],
  },
  {
    name: 'dav1d',
    version: '1.5.5',
    url: 'https://downloads.videolan.org/pub/videolan/dav1d/1.5.5/dav1d-1.5.5.tar.xz',
    // From the .sha256 beside it.
    sha256: 'ca96b1d0ba3f01f55de7231d775892b64994ba061aaeeaaa4f662a390b3abf9e',
    licence: 'BSD 2-Clause',
    texts: ['COPYING', 'doc/PATENTS'],
    build: meson('-Denable_tools=false', '-Denable_tests=false'),
  },
  {
    name: 'zimg',
    version: '3.0.6',
    url: 'https://github.com/sekrit-twc/zimg/archive/refs/tags/release-3.0.6.tar.gz',
    // Published nowhere: the files are those of the tag, by git's own hash of them.
    sha256: 'be89390f13a5c9b2388ce0f44a5e89364a20c1c57ce46d382b1fcc3967057577',
    licence: 'WTFPL',
    texts: ['COPYING'],
    build: [['autoreconf', '--install', '--force'], ...configure('STL_LIBS=-lc++')],
  },
  {
    name: 'FFmpeg',
    version: FFMPEG,
    url: `https://ffmpeg.org/releases/ffmpeg-${FFMPEG}.tar.xz`,
    // Published with a signature alone, which is good, by the release key on ffmpeg.org/download.html.
    sha256: '8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e',
    licence: 'LGPL 2.1 or later',
    texts: ['LICENSE.md', 'COPYING.LGPLv2.1'],
    build: [
      [
        ...['./configure', '--cc=clang', '--disable-gpl', '--disable-nonfree', '--disable-version3'],
        // The app hands it files and pipes.
        ...['--disable-network', '--disable-ffplay', '--disable-doc', '--disable-debug'],
        // Only what is named here, not what else is installed where it is compiled.
        ...['--disable-autodetect', '--enable-audiotoolbox', '--enable-videotoolbox', '--enable-bzlib', '--enable-iconv', '--enable-zlib'],
        ...['--enable-libass', '--enable-libdav1d', '--enable-libfreetype', '--enable-libfribidi', '--enable-libharfbuzz'],
        ...['--enable-libopus', '--enable-libsvtav1', '--enable-libvpx', '--enable-libzimg', '--pkg-config-flags=--static'],
      ],
      ['make', `-j${availableParallelism()}`, 'ffmpeg', 'ffprobe'],
    ],
  },
]

/** All that a build sees of the environment: the step that packages the app has the signing secrets in its own. */
const env = {
  PATH: process.env['PATH'],
  HOME: homedir(),
  TMPDIR: process.env['TMPDIR'],
  MACOSX_DEPLOYMENT_TARGET: MACOS,
  // In place of Homebrew's, whose libraries no other Mac has.
  PKG_CONFIG_LIBDIR: join(prefix, 'lib', 'pkgconfig'),
  CPPFLAGS: NO_NEWER,
}

/** Runs a command and returns what it says, which is shown only when it fails: all of it is some 20,000 lines. */
function run([command, ...args], cwd = work) {
  const { status, error, stdout, stderr } = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: Infinity })
  if (error) throw error
  if (status === 0) return stdout
  const last = [stdout, stderr].map((text) => text.split('\n').slice(-60).join('\n')).join('\n')
  throw new Error(`${command} ${args.join(' ')} in ${cwd} exited with ${status}:\n${last}`)
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** By curl: GitLab refuses an archive to the `Sec-Fetch-Mode: cors` that Node's own fetch always sends. */
async function download({ url, sha256: expected }, folder) {
  const file = join(folder, basename(url))
  run(['curl', '--fail', '--silent', '--show-error', '--location', '--output', file, url])
  if (sha256(await readFile(file)) !== expected) throw new Error(`${url} does not match its SHA-256`)
}

/** A user's Mac has only the system's own libraries, and one that MACOS lacks must not keep the program from starting. */
function checkLibraries(program) {
  const libraries = run(['otool', '-L', program]).split('\n').slice(1).filter(Boolean)
  const wrong = libraries.filter(
    (line) => !/^\s+\/(usr\/lib|System\/Library)\//.test(line) || (/\/libhvf\./.test(line) && !/weak/.test(line)),
  )
  if (wrong.length) throw new Error(`${program} needs what a Mac may not have:\n${wrong.join('\n')}`)
}

const readme = `FFmpeg ${FFMPEG} as PiCreation ships it on macOS

ffmpeg and ffprobe are under the GNU Lesser General Public License, version 2.1 or later. They are compiled from the
releases below, whose own licences are in the folders here. All of that source, with the script that compiles it, is
${tarball}.tar, beside the installers on https://github.com/ShallowElec/PiCreation/releases.

${LIBRARIES.map(({ name, version, url, licence }) => `${name} ${version}, ${licence}\n  ${url}`).join('\n')}

FFmpeg is configured with:
  ${LIBRARIES.at(-1).build[0].slice(1).join(' ')}

Portions of this software are copyright © 2026 The FreeType Project (https://freetype.org). All rights reserved.
`

/** Compiles everything in `work`, which stays there when it fails, and moves the result to `kept`. */
async function build(kept) {
  await rm(work, { recursive: true, force: true })
  const sources = join(work, tarball)
  const out = join(work, 'out')
  const licences = join(out, 'ffmpeg', 'licences')
  await mkdir(sources, { recursive: true })
  await mkdir(licences, { recursive: true })
  for (const library of LIBRARIES) await download(library, sources)
  for (const { name, version, url, texts, build } of LIBRARIES) {
    const began = Date.now()
    const folder = join(work, name)
    await mkdir(folder)
    run(['tar', '-xf', join(sources, basename(url)), '-C', folder, '--strip-components', '1'])
    for (const command of build) run(command, folder)
    for (const text of texts) await cp(join(folder, text), join(licences, name, text))
    console.log(`[ffmpeg] compiled ${name} ${version} in ${Math.round((Date.now() - began) / 1000)} s`)
  }
  for (const program of ['ffmpeg', 'ffprobe']) {
    const built = join(work, 'FFmpeg', program)
    checkLibraries(built)
    await cp(built, join(out, 'ffmpeg', program))
  }
  await writeFile(join(licences, 'README'), readme)
  await cp(script, join(sources, basename(script)))
  run(['tar', '-cf', join(out, `${tarball}.tar`), tarball])
  await rename(out, kept)
  await rm(work, { recursive: true })
}

// The app is built for Apple silicon alone.
if (process.platform === 'darwin' && process.arch === 'arm64') {
  const kept = join(cache, sha256(await readFile(script)))
  if (!existsSync(kept)) await build(kept)
  await rm(join(dist, 'ffmpeg'), { recursive: true, force: true })
  await cp(kept, dist, { recursive: true })
  console.log(`[ffmpeg] FFmpeg ${FFMPEG} for darwin-arm64 in ${join(dist, 'ffmpeg')}`)
}
