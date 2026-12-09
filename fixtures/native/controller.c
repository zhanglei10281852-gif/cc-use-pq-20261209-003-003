#define _POSIX_C_SOURCE 200809L
#include <dlfcn.h>
#include <poll.h>
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

typedef int (*curve)(int);

struct sample {
    uint32_t magic;
    uint16_t abi;
    uint16_t size;
    uint32_t generation;
    int32_t ambient;
    int32_t inlet;
    int32_t output;
    uint32_t flags;
    uint32_t reserved;
    curve selected;
};

_Static_assert(sizeof(struct sample) == 40, "commissioning frame width");
_Static_assert(offsetof(struct sample, selected) == 32, "commissioning pointer offset");
volatile struct sample live_state = { .magic = 0x544e4556, .abi = 1, .size = 40 };

/*
 * Active-observation frame.  The sequence is a seqlock: the writer makes it
 * odd before touching any other field and even again once the whole instant
 * has been published.  A sequence value therefore identifies one complete
 * control instant; equal content before and after a transient change does not
 * identify it because the sequence advances on every publication.
 */
struct watch_sample {
    uint32_t magic;
    uint16_t abi;
    uint16_t size;
    uint32_t sequence;
    uint32_t stage;
    int32_t ambient;
    int32_t inlet;
    int32_t output;
    uint32_t flags;
    uint32_t reserved;
    curve selected;
};

_Static_assert(sizeof(struct watch_sample) == 48, "active-observation frame width");
_Static_assert(offsetof(struct watch_sample, selected) == 40, "active-observation pointer offset");
volatile struct watch_sample watch_state = { .magic = 0x57415456, .abi = 2, .size = 48 };

int local_reserve(int inlet) {
    return inlet / 10 + 10;
}

static void observe(unsigned generation, int ambient, int inlet, unsigned flags, curve selected) {
    live_state.generation = generation;
    live_state.ambient = ambient;
    live_state.inlet = inlet;
    live_state.output = selected(inlet);
    live_state.flags = flags;
    live_state.selected = selected;
}

static int hold(unsigned phase) {
    char line[32];
    return printf("HOLD %u\n", phase) > 0 && fflush(stdout) == 0 &&
        fgets(line, sizeof(line), stdin) && strcmp(line, "continue\n") == 0;
}

static void sleep_ms(long milliseconds) {
    struct timespec delay = { milliseconds / 1000, (milliseconds % 1000) * 1000000L };
    while (nanosleep(&delay, &delay) == -1) { }
}

static void begin_watch_update(void) {
    uint32_t sequence = __atomic_load_n(&watch_state.sequence, __ATOMIC_RELAXED);
    __atomic_store_n(&watch_state.sequence, sequence + 1, __ATOMIC_RELAXED);
    __atomic_thread_fence(__ATOMIC_RELEASE);
}

static void end_watch_update(void) {
    uint32_t sequence = __atomic_load_n(&watch_state.sequence, __ATOMIC_RELAXED);
    __atomic_thread_fence(__ATOMIC_RELEASE);
    __atomic_store_n(&watch_state.sequence, sequence + 1, __ATOMIC_RELEASE);
}

static void write_watch_fields(unsigned stage, int ambient, int inlet, unsigned flags, curve selected) {
    watch_state.stage = stage;
    watch_state.ambient = ambient;
    watch_state.inlet = inlet;
    watch_state.output = selected(inlet);
    watch_state.flags = flags;
    watch_state.selected = selected;
}

static void publish_watch(unsigned stage, int ambient, int inlet, unsigned flags, curve selected) {
    begin_watch_update();
    write_watch_fields(stage, ambient, inlet, flags, selected);
    end_watch_update();
}

/* The parent closes stdin to ask a live controller to stop; polling keeps the
 * control loop responsive without a blocking read. */
static int closing(void) {
    struct pollfd input = { STDIN_FILENO, POLLIN, 0 };
    if (poll(&input, 1, 0) <= 0) return 0;
    char byte;
    return read(STDIN_FILENO, &byte, 1) == 0;
}

static int ready(void) {
    return printf("READY\n") > 0 && fflush(stdout) == 0;
}

static int live_main(const char *scenario, curve quiet, curve fresh) {
    if (strcmp(scenario, "normal") == 0) {
        /* A steady quiet condition.  The controller republishes one complete
         * settled instant on every control tick, so a request observes an
         * instant published after it started. */
        if (!ready()) return 65;
        while (!closing()) {
            publish_watch(2, 215, 225, 0, quiet);
            sleep_ms(10);
        }
        return 0;
    }
    if (strcmp(scenario, "blocked") == 0) {
        if (!ready()) return 65;
        while (!closing()) {
            publish_watch(2, 128, 142, 2, local_reserve);
            sleep_ms(10);
        }
        return 0;
    }
    if (strcmp(scenario, "draft") == 0) {
        /* The request arrives while the inlet has just switched to cold air.
         * The settled cold-air instant stays published for long enough that a
         * request window lands inside it; afterwards the controller returns to
         * its original readings and policy. */
        if (!ready()) return 65;
        long held = 0;
        while (held < 600 && !closing()) {
            publish_watch(2, 128, 141, 0, fresh);
            sleep_ms(10);
            held += 10;
        }
        while (!closing()) {
            publish_watch(1, 215, 225, 0, quiet);
            sleep_ms(10);
        }
        return 0;
    }
    if (strcmp(scenario, "switching") == 0) {
        /* The control state flips between two complete instants, so a record
         * that mixed fields from both would be internally inconsistent. */
        if (!ready()) return 65;
        while (!closing()) {
            publish_watch(2, 128, 141, 0, fresh);
            sleep_ms(30);
            if (closing()) break;
            publish_watch(1, 215, 225, 0, quiet);
            sleep_ms(20);
        }
        return 0;
    }
    if (strcmp(scenario, "contended") == 0) {
        /* One update stays in flight longer than the longest permitted
         * observation window, then the controller settles.  A request during
         * the update is retryable; the controller keeps running and a later
         * request sees one complete settled instant. */
        if (!ready()) return 65;
        begin_watch_update();
        long held = 0;
        while (held < 1200) {
            if (closing()) {
                end_watch_update();
                return 0;
            }
            sleep_ms(10);
            held += 10;
        }
        write_watch_fields(2, 128, 141, 0, fresh);
        end_watch_update();
        while (!closing()) {
            publish_watch(2, 128, 141, 0, fresh);
            sleep_ms(10);
        }
        return 0;
    }
    if (strcmp(scenario, "exiting") == 0) {
        /* A controller that stops after answering readiness but before it
         * publishes any control instant. */
        if (!ready()) return 65;
        sleep_ms(40);
        return 0;
    }
    return 64;
}

int main(int argc, char **argv) {
    if (argc == 3) {
        if (strcmp(argv[1], "live") != 0) return 64;
    } else if (argc != 2) {
        return 64;
    }
    void *quiet = dlopen("./quiet.so", RTLD_NOW | RTLD_LOCAL);
    void *fresh = dlopen("./fresh.so", RTLD_NOW | RTLD_LOCAL);
    if (!quiet || !fresh) return 65;
    curve startup = (curve)dlsym(quiet, "quiet_profile");
    curve boost = (curve)dlsym(fresh, "fresh_profile");
    if (!startup || !boost) return 66;

    if (argc == 3) {
        int status = live_main(argv[2], startup, boost);
        dlclose(fresh);
        dlclose(quiet);
        return status;
    }

    observe(1, 215, 220, 1, startup);
    if (!hold(1)) return 67;
    if (strcmp(argv[1], "normal") == 0) {
        observe(2, 215, 225, 0, startup);
    } else if (strcmp(argv[1], "draft") == 0) {
        observe(2, 128, 141, 0, boost);
    } else if (strcmp(argv[1], "blocked") == 0) {
        observe(2, 128, 142, 2, local_reserve);
    } else {
        return 68;
    }
    if (!hold(2)) return 69;
    dlclose(fresh);
    dlclose(quiet);
    return 0;
}
