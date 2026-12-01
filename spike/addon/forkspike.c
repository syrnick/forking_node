// Phase 0 throwaway addon: a bare fork(2) for Node.js.
//
// Deliberately naive, per PLAN.md Phase 0: the V8 platform threads, the
// delayed-task scheduler and the libuv pool are left idle but NOT joined.
// The child calls uv_loop_fork() before returning to JavaScript.
#define NAPI_VERSION 8
#include <node_api.h>
#include <uv.h>

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#define CHECK(call)                                                     \
  do {                                                                  \
    if ((call) != napi_ok) {                                            \
      napi_throw_error(env, NULL, "napi call failed: " #call);         \
      return NULL;                                                      \
    }                                                                   \
  } while (0)

static napi_value make_int(napi_env env, int64_t v) {
  napi_value out;
  napi_create_int64(env, v, &out);
  return out;
}

// fork() -> child pid in the parent, 0 in the child, -errno on failure.
static napi_value Fork(napi_env env, napi_callback_info info) {
  uv_loop_t* loop;
  CHECK(napi_get_uv_event_loop(env, &loop));
  pid_t pid = fork();
  if (pid < 0) return make_int(env, -errno);
  if (pid == 0) {
    int r = uv_loop_fork(loop);
    if (r != 0) {
      fprintf(stderr, "uv_loop_fork failed: %s\n", uv_strerror(r));
      _exit(70);
    }
  }
  return make_int(env, pid);
}

// listenTcp(port) -> [fd, boundPort]. Bind and listen on 127.0.0.1 without
// registering with the event loop, so the master never accepts.
static napi_value ListenTcp(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  int32_t port = 0;
  CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
  if (argc > 0) CHECK(napi_get_value_int32(env, argv[0], &port));

  int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) { napi_throw_error(env, NULL, strerror(errno)); return NULL; }
  int one = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  addr.sin_port = htons((uint16_t)port);
  if (bind(fd, (struct sockaddr*)&addr, sizeof(addr)) != 0 ||
      listen(fd, 511) != 0) {
    int e = errno;
    close(fd);
    napi_throw_error(env, NULL, strerror(e));
    return NULL;
  }
  socklen_t len = sizeof(addr);
  getsockname(fd, (struct sockaddr*)&addr, &len);

  napi_value arr;
  CHECK(napi_create_array_with_length(env, 2, &arr));
  CHECK(napi_set_element(env, arr, 0, make_int(env, fd)));
  CHECK(napi_set_element(env, arr, 1, make_int(env, ntohs(addr.sin_port))));
  return arr;
}

// clearCloexec(fd): lets a spawned cold-boot process inherit the socket.
static napi_value ClearCloexec(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  int32_t fd;
  CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
  CHECK(napi_get_value_int32(env, argv[0], &fd));
  return make_int(env, fcntl(fd, F_SETFD, 0));
}

// threads() -> ["tid:comm", ...] from /proc/self/task.
static napi_value Threads(napi_env env, napi_callback_info info) {
  napi_value arr;
  CHECK(napi_create_array(env, &arr));
  DIR* d = opendir("/proc/self/task");
  if (!d) return arr;
  struct dirent* e;
  uint32_t i = 0;
  while ((e = readdir(d)) != NULL) {
    if (e->d_name[0] == '.') continue;
    char path[300], comm[64] = "?", buf[340];
    snprintf(path, sizeof(path), "/proc/self/task/%s/comm", e->d_name);
    FILE* f = fopen(path, "r");
    if (f) {
      if (fgets(comm, sizeof(comm), f)) comm[strcspn(comm, "\n")] = 0;
      fclose(f);
    }
    snprintf(buf, sizeof(buf), "%s:%s", e->d_name, comm);
    napi_value s;
    napi_create_string_utf8(env, buf, NAPI_AUTO_LENGTH, &s);
    napi_set_element(env, arr, i++, s);
  }
  closedir(d);
  return arr;
}

// hardExit(code): _exit(2), skipping Node/V8 teardown.
static napi_value HardExit(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  int32_t code = 0;
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc > 0) napi_get_value_int32(env, argv[0], &code);
  fflush(NULL);
  _exit(code);
  return NULL;
}

// waitpid(pid, nohang) -> [pid, exitCode, termSignal]; pid 0 if still running.
static napi_value WaitPid(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  int32_t pid = -1;
  bool nohang = false;
  CHECK(napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
  CHECK(napi_get_value_int32(env, argv[0], &pid));
  if (argc > 1) CHECK(napi_get_value_bool(env, argv[1], &nohang));
  int status = 0;
  pid_t r;
  do r = waitpid(pid, &status, nohang ? WNOHANG : 0); while (r < 0 && errno == EINTR);
  napi_value arr;
  CHECK(napi_create_array_with_length(env, 3, &arr));
  napi_set_element(env, arr, 0, make_int(env, r < 0 ? -errno : r));
  napi_set_element(env, arr, 1, make_int(env, r > 0 && WIFEXITED(status) ? WEXITSTATUS(status) : -1));
  napi_set_element(env, arr, 2, make_int(env, r > 0 && WIFSIGNALED(status) ? WTERMSIG(status) : 0));
  return arr;
}

static napi_value GetPid(napi_env env, napi_callback_info info) {
  return make_int(env, getpid());
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor props[] = {
    {"fork", NULL, Fork, NULL, NULL, NULL, napi_default, NULL},
    {"listenTcp", NULL, ListenTcp, NULL, NULL, NULL, napi_default, NULL},
    {"clearCloexec", NULL, ClearCloexec, NULL, NULL, NULL, napi_default, NULL},
    {"threads", NULL, Threads, NULL, NULL, NULL, napi_default, NULL},
    {"waitpid", NULL, WaitPid, NULL, NULL, NULL, napi_default, NULL},
    {"getpid", NULL, GetPid, NULL, NULL, NULL, napi_default, NULL},
    {"hardExit", NULL, HardExit, NULL, NULL, NULL, napi_default, NULL},
  };
  CHECK(napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props));
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
