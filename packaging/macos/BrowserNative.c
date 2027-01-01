// Chrome starts this signed executable with the extension origin as argv[1].
// Keep this process as the Node worker's parent so it can check the launch path.
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#define RESOURCES "/Applications/OpenNova.app/Contents/Resources"
#define HOST RESOURCES "/runtime/bin/opennova-browser-native"
#define NODE RESOURCES "/runtime/bin/node"
#define ENTRY RESOURCES "/app/services/runtime/browser-native.mjs"
#define ORIGIN "chrome-extension://cmdbmkpmhcgehnhjgdmhlogjlciapmnd/"

static bool regularFile(const char *file) {
    char path[PATH_MAX];
    struct stat st;
    return realpath(file, path) && strcmp(path, file) == 0 &&
        lstat(file, &st) == 0 && S_ISREG(st.st_mode) && st.st_nlink == 1 &&
        (st.st_uid == getuid() || st.st_uid == 0) && !(st.st_mode & 0022);
}

// Match Google's Developer ID, narrowed to the stable Google Chrome identifier.
// Native messaging on macOS uses a direct launch from the browser process.
static bool chromeParent(pid_t pid) {
    if (pid <= 1 || pid != getppid()) return false;
    CFNumberRef number = CFNumberCreate(NULL, kCFNumberIntType, &pid);
    if (!number) return false;
    const void *keys[] = {kSecGuestAttributePid};
    const void *values[] = {number};
    CFDictionaryRef attributes = CFDictionaryCreate(NULL, keys, values, 1,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    CFRelease(number);
    if (!attributes) return false;
    SecCodeRef parent = NULL;
    SecRequirementRef requirement = NULL;
    CFStringRef rule = CFSTR("identifier \"com.google.Chrome\" and anchor apple generic "
        "and certificate 1[field.1.2.840.113635.100.6.2.6] exists "
        "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists "
        "and certificate leaf[subject.OU] = \"EQHXZ8M8AV\"");
    bool valid = SecRequirementCreateWithString(rule, kSecCSDefaultFlags, &requirement) == errSecSuccess &&
        SecCodeCopyGuestWithAttributes(NULL, attributes, kSecCSDefaultFlags, &parent) == errSecSuccess &&
        SecCodeCheckValidity(parent, kSecCSDefaultFlags, requirement) == errSecSuccess && pid == getppid();
    if (requirement) CFRelease(requirement);
    if (parent) CFRelease(parent);
    CFRelease(attributes);
    return valid;
}

int main(int argc, char **argv) {
    char path[PROC_PIDPATHINFO_MAXSIZE];
    struct stat input, output;
    const pid_t browser = getppid();
    if (argc != 2 || strcmp(argv[0], HOST) || strcmp(argv[1], ORIGIN) ||
        getuid() != geteuid() || geteuid() == 0 ||
        proc_pidpath(getpid(), path, sizeof(path)) <= 0 || strcmp(path, HOST) ||
        !regularFile(HOST) || !regularFile(NODE) || !regularFile(ENTRY) ||
        fstat(STDIN_FILENO, &input) || !S_ISFIFO(input.st_mode) ||
        fstat(STDOUT_FILENO, &output) || !S_ISFIFO(output.st_mode) ||
        !chromeParent(browser)) return 1;

    umask(0077);
    if (chdir("/")) return 1;
    char *args[] = {NODE, ENTRY, ORIGIN, NULL};
    char *env[] = {"PATH=/usr/bin:/bin", NULL};
    posix_spawnattr_t attr;
    posix_spawn_file_actions_t actions;
    pid_t child;
    if (posix_spawnattr_init(&attr) ||
        posix_spawnattr_setflags(&attr, POSIX_SPAWN_CLOEXEC_DEFAULT) ||
        posix_spawn_file_actions_init(&actions) ||
        posix_spawn_file_actions_addinherit_np(&actions, STDIN_FILENO) ||
        posix_spawn_file_actions_addinherit_np(&actions, STDOUT_FILENO) ||
        posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0) ||
        getppid() != browser || posix_spawn(&child, NODE, &actions, &attr, args, env)) return 1;
    posix_spawn_file_actions_destroy(&actions);
    posix_spawnattr_destroy(&attr);
    close(STDIN_FILENO);
    close(STDOUT_FILENO);
    int status;
    while (waitpid(child, &status, 0) < 0) {
        if (errno != EINTR) return 1;
    }
    return WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : 1;
}
