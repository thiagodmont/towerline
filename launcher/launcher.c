// Towerline's launcher (macOS): launchd starts it, and it starts the agent, and starts it again when it ends.
//
//   towerline-launcher PROGRAM [ARGUMENT…]   runs PROGRAM until it ends with 0, or this is asked to stop
//   towerline-launcher --check               says that this is one, and which
//
// Why there is one: macOS asks the user before a program may read what is in Documents, and keeps the answer for the
// program that is responsible: the one launchd started, known by its path and its signature. The agent is another
// program at each version, so it was asked about at each. And once an upgrade had deleted the agent's file, macOS
// refused the folder to all it had started, as it couldn't tell whose they were. This program is copied once to
// Towerline's folder (`towerline agent install`), stays the same file from version to version, and doesn't end when the
// agent does (docs/PLAN.md › The local agent). So: change it only when it must be, as macOS then asks once more.

#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <sys/event.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

// What `--check` prints: `src/launcher.ts` keeps an installed one that says this.
#define KNOWN "towerline-launcher 1"

// Between two starts: as launchd's service had it (`ThrottleInterval`). When PROGRAM can't be started, as in the
// moment an upgrade replaces it, a little longer each time, up to LONGEST.
#define AGAIN 1
#define LONGEST 10

// How the agent ends when it is to be started again (`EXIT.restart`): at once then, as runs wait for it.
#define RESTART 75

static const int asked[] = {SIGTERM, SIGINT, SIGHUP};
#define ASKED (sizeof(asked) / sizeof(asked[0]))

static void say(const char *what, int error) {
  fprintf(stderr, "towerline launcher: %s: %s\n", what, strerror(error));
}

// Starts PROGRAM as a launchd service would: every signal as by default, none blocked. Its process id, or 0.
static pid_t start(char **command) {
  posix_spawnattr_t how;
  sigset_t none, all;
  pid_t child = 0;
  sigemptyset(&none);
  sigfillset(&all);
  posix_spawnattr_init(&how);
  posix_spawnattr_setsigmask(&how, &none);
  posix_spawnattr_setsigdefault(&how, &all);
  posix_spawnattr_setflags(&how, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
  int error = posix_spawn(&child, command[0], NULL, &how, command, environ);
  posix_spawnattr_destroy(&how);
  if (error == 0) return child;
  say(command[0], error);
  return 0;
}

// Waits for the next signal, `seconds` at most (for ever when negative): which one, or 0 once the time is up.
static int next(int queue, int seconds) {
  struct timespec most = {seconds, 0};
  struct kevent event;
  for (;;) {
    int got = kevent(queue, NULL, 0, &event, 1, seconds < 0 ? NULL : &most);
    if (got > 0) return (int)event.ident;
    if (got == 0) return 0;
    if (errno != EINTR) return SIGTERM;
  }
}

int main(int count, char **given) {
  if (count == 2 && strcmp(given[1], "--check") == 0) {
    puts(KNOWN);
    return 0;
  }
  if (count < 2 || given[1][0] != '/') {
    fprintf(stderr, "usage: towerline-launcher /path/to/program [argument...]\n");
    return 2;
  }

  // Heard through the queue, from before the first start: none is lost in between.
  int queue = kqueue();
  if (queue < 0) {
    say("kqueue", errno);
    return 1;
  }
  struct kevent hear;
  for (size_t i = 0; i < ASKED; i++) {
    signal(asked[i], SIG_IGN);
    EV_SET(&hear, asked[i], EVFILT_SIGNAL, EV_ADD, 0, 0, NULL);
    if (kevent(queue, &hear, 1, NULL, 0, NULL) < 0) {
      say("kevent", errno);
      return 1;
    }
  }
  EV_SET(&hear, SIGCHLD, EVFILT_SIGNAL, EV_ADD, 0, 0, NULL);
  if (kevent(queue, &hear, 1, NULL, 0, NULL) < 0) {
    say("kevent", errno);
    return 1;
  }

  int pause = AGAIN;
  for (;;) {
    time_t since = time(NULL);
    pid_t child = start(given + 1);
    if (child == 0) {
      // Only a signal that asks this to stop ends the wait.
      for (int heard; (heard = next(queue, pause)) != 0;)
        if (heard != SIGCHLD) return 0;
      pause = pause * 2 > LONGEST ? LONGEST : pause * 2;
      continue;
    }
    pause = AGAIN;
    int stopping = 0, status = 0;
    for (;;) {
      pid_t ended = waitpid(child, &status, WNOHANG);
      if (ended == child || (ended < 0 && errno == ECHILD)) break;
      int heard = next(queue, -1);
      if (heard == SIGCHLD) continue;
      // Asked to stop: PROGRAM is, and this ends once it did.
      stopping = 1;
      kill(child, heard);
    }
    if (stopping) return 0;
    if (WIFEXITED(status) && WEXITSTATUS(status) == 0) return 0;
    if (WIFEXITED(status) && WEXITSTATUS(status) == RESTART && time(NULL) - since > AGAIN) continue;
    for (int heard; (heard = next(queue, AGAIN)) != 0;)
      if (heard != SIGCHLD) return 0;
  }
}
