#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

/* Keep every ancestor pinned until the descriptor and the entire chain
 * have been checked. The caller owns the returned descriptor. */
int browsen_open_verified(const char *path, uint64_t limit) {
    if (!path || path[0] != '/' || !path[1] || strstr(path, "//") ||
        path[strlen(path) - 1] == '/') {
        errno = EINVAL;
        return -1;
    }
    size_t count = 0;
    for (const char *p = path; *p; ++p) count += *p == '/';
    struct entry { int fd; char *name; struct stat st; };
    struct entry *chain = calloc(count + 1, sizeof *chain);
    char *copy = strdup(path);
    int result = -1, error = EACCES;
    size_t opened = 0;
    if (!chain || !copy) { error = ENOMEM; goto done; }
    char *cursor = NULL;
    for (size_t i = 0; i <= count; ++i) {
        struct entry *e = &chain[i];
        e->name = i ? strtok_r(i == 1 ? copy : NULL, "/", &cursor) : "/";
        if (!e->name || !strcmp(e->name, ".") || !strcmp(e->name, "..")) goto done;
        int flags = O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY;
        if (i < count) flags |= O_DIRECTORY;
        e->fd = openat(i ? chain[i-1].fd : AT_FDCWD, e->name, flags);
        if (e->fd < 0) { error = errno; goto done; }
        ++opened;
        if (fstat(e->fd, &e->st)) goto done;
        mode_t mode = e->st.st_mode;
        uid_t owner = e->st.st_uid;
        if (i == count) {
            if (!S_ISREG(mode) || owner != geteuid() || (mode & 022) ||
                e->st.st_nlink != 1 || e->st.st_dev != chain[i-1].st.st_dev) goto done;
            if ((uint64_t)e->st.st_size > limit) { error = EFBIG; goto done; }
        } else if (!S_ISDIR(mode) || (owner && owner != geteuid()) ||
                   ((mode & 022) && (owner || !(mode & 01000)))) goto done;
    }
    for (size_t i = count; i > 0; --i) {
        struct stat now;
        struct entry *e = &chain[i];
        if (fstatat(chain[i-1].fd, e->name, &now, AT_SYMLINK_NOFOLLOW) ||
            now.st_dev != e->st.st_dev || now.st_ino != e->st.st_ino ||
            now.st_mode != e->st.st_mode || now.st_uid != e->st.st_uid ||
            (i == count && (now.st_nlink != 1 || now.st_size != e->st.st_size))) goto done;
    }
    result = chain[--opened].fd;
done:
    while (opened) close(chain[--opened].fd);
    free(chain);
    free(copy);
    if (result < 0) errno = error;
    return result;
}
