#define _GNU_SOURCE
#include <sys/types.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <inttypes.h>
#include <stdio.h>
#include <unistd.h>

/* The parent passes the connected stream as fd 3, never a peer claim. */
int main(void) {
    const int fd = 3;
    struct sockaddr_storage addr;
    socklen_t len = sizeof(addr);
    int type;
    uid_t uid;
    gid_t gid;
    pid_t pid;

    if (getpeername(fd, (struct sockaddr *)&addr, &len) || addr.ss_family != AF_UNIX)
        return 1;
    len = sizeof(type);
    if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &len) || type != SOCK_STREAM)
        return 1;

#if defined(__linux__)
    struct ucred cred;
    len = sizeof(cred);
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) || len != sizeof(cred))
        return 1;
    uid = cred.uid;
    gid = cred.gid;
    pid = cred.pid;
#else
    if (getpeereid(fd, &uid, &gid))
        return 1;
#if defined(LOCAL_PEERPID)
    len = sizeof(pid);
    if (getsockopt(fd, 0, LOCAL_PEERPID, &pid, &len) || len != sizeof(pid))
        return 1;
#elif defined(__OpenBSD__)
    struct sockpeercred cred;
    len = sizeof(cred);
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) || len != sizeof(cred))
        return 1;
    pid = cred.pid;
#else
    /* getpeereid alone cannot attest a PID. */
    return 1;
#endif
#endif
    if (uid != geteuid() || pid <= 0)
        return 1;
    return printf("%ju %ju %jd\n", (uintmax_t)uid, (uintmax_t)gid, (intmax_t)pid) < 0;
}
