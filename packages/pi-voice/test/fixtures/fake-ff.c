/*
 * A fake ffmpeg/ffplay for the audio tests.
 *
 * The transport spawns `ffmpegPath`/`ffplayPath` directly, so the only way to
 * exercise the start/stop/probe paths without a real device is a real
 * executable that behaves like one. A .cmd shim will not do: Node refuses to
 * spawn .bat/.cmd without a shell (CVE-2024-27980), and spawnManaged does not
  * use one.
 *
 * Behaviour is driven by argv and the environment so one binary covers every
 * case:
 *
 *   FAKE_VERSION=1        answer `-version` with success (default: succeed)
 *   FAKE_LIST_DEVICES=1   answer `-list_devices` with a device list
 *   FAKE_FRAMES=n         write n 640-byte 16 kHz mono frames to stdout
 *   FAKE_FRAME_MS=n       delay between frames (default 0)
 *   FAKE_EXIT=n           exit with this code after the frames (default 0)
 *   FAKE_SLEEP_MS=n       capture: sleep before emitting frames
 *   FAKE_PLAYER_SLEEP_MS=n  player: stay alive this long
 *   FAKE_LOG=path         append one line per spawn (for counting respawns)
 *   FAKE_AMPLITUDE=n      fill each frame with this constant sample (default 0)
 *
 * The program name decides the role: anything containing "ffplay" is the
 * player, everything else is the capture side.
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/*
 * Windows and POSIX sleep/pid.
 *
 * This file used to include <windows.h> unconditionally, so on Linux and macOS
 * the compile failed and every fake-binary test printed "skip" even with a
 * compiler present - which is exactly where process-group and EPIPE behaviour
 * differs from Windows.
 */
#ifdef _WIN32
#include <windows.h>
static void fake_sleep_ms(int ms) { Sleep((DWORD)ms); }
static unsigned long fake_pid(void) { return (unsigned long)GetCurrentProcessId(); }
#else
#include <unistd.h>
static void fake_sleep_ms(int ms) { usleep((useconds_t)ms * 1000); }
static unsigned long fake_pid(void) { return (unsigned long)getpid(); }
#endif

/** Last path component, for either separator: the role is read from argv[0]. */
static const char *base_name(const char *path) {
    const char *slash = strrchr(path, '/');
    const char *backslash = strrchr(path, '\\');
    const char *cut = slash > backslash ? slash : backslash;

    return cut ? cut + 1 : path;
}

static int env_int(const char *name, int fallback) {
    const char *value = getenv(name);

    if (!value || !*value) {
        return fallback;
    }

    return atoi(value);
}

static int has_arg(int argc, char **argv, const char *want) {
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], want) == 0) {
            return 1;
        }
    }

    return 0;
}

static void log_spawn(const char *program, int argc, char **argv) {
    const char *path = getenv("FAKE_LOG");

    if (!path || !*path) {
        return;
    }

    FILE *out = fopen(path, "a");

    if (!out) {
        return;
    }

    // The role separates capture from the -list_devices probe, and the pid lets
    // a test prove the child is really gone (AUDIO-016).
    const char *role = strstr(program, "ffplay") ? "player" : (has_arg(argc, argv, "-list_devices") ? "probe" : "capture");

    fprintf(out, "%s role=%s pid=%lu\n", program, role, fake_pid());
    fclose(out);
}

int main(int argc, char **argv) {
    const char *program = base_name(argv[0]);

    const int is_player = strstr(program, "ffplay") != NULL;
    // The player and the capture side need different delays: the player must
    // stay alive so play() has a pipe, while capture must emit at once.
    const int sleep_ms = is_player
        ? env_int("FAKE_PLAYER_SLEEP_MS", 0)
        : env_int("FAKE_SLEEP_MS", 0);

    // Logged only for real runs: the -version/-list_devices probes above must
    // not be counted, or a respawn test would pass without any respawn.
    log_spawn(program, argc, argv);

    // A real binary answers -version/-list_devices instantly; the probe relies
    // that, so FAKE_SLEEP_MS must not delay them.
    if (has_arg(argc, argv, "-version")) {
        if (env_int("FAKE_VERSION", 1)) {
            printf("ffmpeg version 6.0-fake\n");

            return 0;
        }

        return 1;
    }

    if (has_arg(argc, argv, "-list_devices")) {
        fprintf(stderr, "ffmpeg version 6.0-fake\n");
        fprintf(stderr, "DirectShow video devices (some may be both video and audio)\n");
        fprintf(stderr, "  \"Microphone (Fake)\" (audio)\n");

        return env_int("FAKE_EXIT", 0);
    }

    if (sleep_ms > 0) {
        fake_sleep_ms(sleep_ms);
    }

    if (is_player) {
        // A player that is killed by a barge-in simply dies; nothing to emit.
        return env_int("FAKE_EXIT", 0);
    }

    const int frames = env_int("FAKE_FRAMES", 0);
    const int frame_ms = env_int("FAKE_FRAME_MS", 0);
    const int amplitude = env_int("FAKE_AMPLITUDE", 0);
    unsigned char frame[640];

    memset(frame, 0, sizeof(frame));

    if (amplitude != 0) {
        for (int i = 0; i < (int)sizeof(frame); i += 2) {
            frame[i] = (unsigned char)(amplitude & 0xff);
            frame[i + 1] = (unsigned char)((amplitude >> 8) & 0xff);
        }
    }

    for (int i = 0; i < frames; i++) {
        fwrite(frame, 1, sizeof(frame), stdout);
        fflush(stdout);

        if (frame_ms > 0) {
            fake_sleep_ms(frame_ms);
        }
    }

    fflush(stdout);

    return env_int("FAKE_EXIT", 0);
}