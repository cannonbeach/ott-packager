/*****************************************************************************
  Copyright (C) 2018-2020 John William

  This program is free software; you can redistribute it and/or modify
  it under the terms of the GNU General Public License as published by
  the Free Software Foundation; either version 2 of the License, or
  (at your option) any later version.

  This program is distributed in the hope that it will be useful,
  but WITHOUT ANY WARRANTY; without even the implied warranty of
  MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
  GNU General Public License for more details.

  You should have received a copy of the GNU General Public License
  along with this program; if not, write to the Free Software
  Foundation, Inc., 51 Franklin Street, Fifth Floor, Boston, MA 02111, USA.

  This program is also available with customization/support packages.
  For more information, please contact me at cannonbeachgoonie@gmail.com

******************************************************************************/

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <errno.h>
#include <pthread.h>
#include <unistd.h>
#include <netdb.h>
#include <semaphore.h>
#include <string.h>
#include <signal.h>
#include <execinfo.h>
#include <syslog.h>
#include <poll.h>
#include <netdb.h>
#include <ifaddrs.h>
#include <math.h>
#include <dirent.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <sys/socket.h>
#include <sys/statvfs.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <linux/if_ether.h>
#include <linux/filter.h>
#include <arpa/inet.h>
#include <net/if.h>

#include "udpsource.h"

typedef struct _local_socket_struct_ {
    int                       unused;
    int                       udp_socket;
    int                       mcast;
    struct ip_mreq            multicastreq;
} local_socket_struct;

static local_socket_struct socket_table[UDP_MAX_SOCKETS];
// the table is used by every udp source thread (open/close/reopen) concurrently
static pthread_mutex_t socket_table_lock = PTHREAD_MUTEX_INITIALIZER;

void socket_udp_global_init(void)
{
    int i;
    pthread_mutex_lock(&socket_table_lock);
    for (i = 0; i < UDP_MAX_SOCKETS; i++) {
        memset(&socket_table[i], 0, sizeof(local_socket_struct));
        socket_table[i].unused = 1;
        socket_table[i].udp_socket = -1;
    }
    pthread_mutex_unlock(&socket_table_lock);
    return;
}

int socket_udp_close(int udp_socket)
{
    int i;

    if (udp_socket < 0) {
        return -1;
    }

    pthread_mutex_lock(&socket_table_lock);
    for (i = 0; i < UDP_MAX_SOCKETS; i++) {
        if (socket_table[i].udp_socket == udp_socket &&
            socket_table[i].unused == 0) {
            if (socket_table[i].mcast) {
                setsockopt(udp_socket, IPPROTO_IP, IP_DROP_MEMBERSHIP,
                           &socket_table[i].multicastreq,
                           sizeof(socket_table[i].multicastreq));
            }
            socket_table[i].unused = 1;
            socket_table[i].udp_socket = -1;
            socket_table[i].mcast = 0;
            break;
        }
    }
    pthread_mutex_unlock(&socket_table_lock);

    // always close the descriptor, even if it was never registered in the
    // table (the old code leaked it in that case)
    close(udp_socket);
    return 0;
}

void socket_udp_global_destroy(void)
{
    int i;
    int sockets[UDP_MAX_SOCKETS];
    int count = 0;

    pthread_mutex_lock(&socket_table_lock);
    for (i = 0; i < UDP_MAX_SOCKETS; i++) {
        if (!socket_table[i].unused && socket_table[i].udp_socket != -1) {
            sockets[count++] = socket_table[i].udp_socket;
        }
    }
    pthread_mutex_unlock(&socket_table_lock);
    for (i = 0; i < count; i++) {
        socket_udp_close(sockets[i]);
    }
    return;
}

int socket_udp_open(const char *iface, const char *addr, int port, int mcast, int flags, int ttl)
{
    struct ifreq ifr;
    struct sockaddr_in local_addr;
    struct in_addr ip_addr;
    struct ifaddrs *ifaddr = NULL;
    struct ifaddrs *ifa = NULL;
    struct in_addr interface_address;

    int new_socket;
    int reuse = 1;
    int retcode;
    int size = UDP_MAX_SOCKET_SIZE;
    char interface_name[UDP_MAX_IFNAME];
    int family = AF_INET;
    int s;
    int registered = 0;
    char host[NI_MAXHOST];

    memset(host, 0, sizeof(host));
    memset(&local_addr, 0, sizeof(local_addr));
    interface_address.s_addr = htonl(INADDR_ANY);

    if (!addr || inet_aton(addr, &ip_addr) == 0) {
        fprintf(stderr,"ERROR: INVALID IP ADDRESS: %s\n",
                addr ? addr : "(null)");
        return -1;
    }
    if (port <= 0 || port > 65535) {
        fprintf(stderr,"ERROR: INVALID PORT: %d\n", port);
        return -1;
    }

    memset(&ifr,0,sizeof(ifr));
    memset(interface_name,0,sizeof(interface_name));

    fprintf(stderr,"socket_udp_open: interface:%s\n", iface ? iface : "(null)");

    snprintf(interface_name, UDP_MAX_IFNAME-1, "%s", iface ? iface : "lo");

    if (ip_addr.s_addr == htonl(INADDR_LOOPBACK)) {
        snprintf(interface_name, UDP_MAX_IFNAME-1, "lo");
    }

    new_socket = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (new_socket < 0) {
        return -1;
    }

    // NOTE: on every error path below the socket is not yet in socket_table, so
    // it has to be closed with close() (socket_udp_close() used to be called
    // here and silently did nothing - leaking a descriptor on every retry)

    retcode = setsockopt(new_socket, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));
    if (retcode < 0) {
        close(new_socket);
        return -1;
    }

    snprintf(ifr.ifr_name, sizeof(ifr.ifr_name), "%s", interface_name);

    retcode = setsockopt(new_socket, SOL_SOCKET, SO_BINDTODEVICE, (void *)&ifr, sizeof(ifr));
    if (retcode < 0) {
        fprintf(stderr,"error: unable to bind to device: %s (are you running as root?  does the device exist?)\n", interface_name);
        close(new_socket);
        return -1;
    }

    if (getifaddrs(&ifaddr) == -1) {
        fprintf(stderr,"getifaddrs fail\n");
        close(new_socket);
        return -1;
    }

    for (ifa = ifaddr; ifa != NULL; ifa = ifa->ifa_next) {
        if (!ifa->ifa_addr || !ifa->ifa_name) {
            continue;
        }
        family = ifa->ifa_addr->sa_family;

        if ((!strcasecmp(ifa->ifa_name, interface_name)) && (family == AF_INET)) {
            s = getnameinfo(ifa->ifa_addr, sizeof(struct sockaddr_in),
                            host, NI_MAXHOST, NULL,
                            0, NI_NUMERICHOST);
            if (s != 0) {
                host[0] = '\0';
            }
            break;
        }
    }
    freeifaddrs(ifaddr);
    if (host[0] == '\0' || inet_aton(host, &interface_address) == 0) {
        // no ipv4 address on the interface - let the kernel pick
        interface_address.s_addr = htonl(INADDR_ANY);
    }

    local_addr.sin_family = AF_INET;
    if (flags == UDP_FLAG_INPUT) {
        fprintf(stderr,"status: setting receiver socket size to: %d\n", size);
        retcode = setsockopt(new_socket, SOL_SOCKET, SO_RCVBUF, &size, sizeof(size));
        if (retcode < 0) {
            close(new_socket);
            return -1;
        }
        local_addr.sin_port = htons(port);
        local_addr.sin_addr.s_addr = ip_addr.s_addr;
    }

    if (flags == UDP_FLAG_OUTPUT) {
        fprintf(stderr,"status: setting output socket size to: %d\n", size);
        retcode = setsockopt(new_socket, SOL_SOCKET, SO_SNDBUF, &size, sizeof(size));
        if (retcode < 0) {
            close(new_socket);
            return -1;
        }
        local_addr.sin_addr.s_addr = interface_address.s_addr;
        local_addr.sin_port = htons(0);
    }

    fprintf(stderr,"status: binding to local address\n");
    retcode = bind(new_socket, (struct sockaddr *)&local_addr, sizeof(local_addr));
    if (retcode < 0) {
        fprintf(stderr,"error: unable to bind to %s:%d (%s)\n", addr, port, strerror(errno));
        close(new_socket);
        return -1;
    }

    fprintf(stderr,"status: mcast flag is: %d\n", mcast);

    pthread_mutex_lock(&socket_table_lock);
    if (mcast && flags == UDP_FLAG_OUTPUT) {
        uint8_t local_ttl;

        fprintf(stderr,"status: interface is defined as output: ttl:%d\n", ttl);
        if (ttl > 32) {
            ttl = 32;
        }
        if (ttl < 0) {
            ttl = 0;
        }
        local_ttl = (uint8_t)ttl;

        setsockopt(new_socket, IPPROTO_IP, IP_MULTICAST_TTL, &local_ttl, sizeof(local_ttl));
        setsockopt(new_socket, IPPROTO_IP, IP_MULTICAST_IF, (char*)&interface_address, sizeof(interface_address));

        for (s = 0; s < UDP_MAX_SOCKETS; s++) {
            if (socket_table[s].unused) {
                socket_table[s].unused = 0;
                socket_table[s].udp_socket = new_socket;
                socket_table[s].mcast = 0;   // only signal for receiver
                registered = 1;
                break;
            }
        }
    } else {
        fprintf(stderr,"status: interface is defined as input: %s\n", host);
        for (s = 0; s < UDP_MAX_SOCKETS; s++) {
            if (socket_table[s].unused) {
                fprintf(stderr,"status: using socket index %d!\n", s);
                socket_table[s].unused = 0;
                socket_table[s].udp_socket = new_socket;
                socket_table[s].mcast = mcast;
                registered = 1;
                if (mcast) {
                    socket_table[s].multicastreq.imr_interface.s_addr = interface_address.s_addr;
                    socket_table[s].multicastreq.imr_multiaddr.s_addr = ip_addr.s_addr;

                    fprintf(stderr,"status: Sending out IGMP JOIN request on interface: %s\n", host);
                    if (setsockopt(new_socket, IPPROTO_IP, IP_ADD_MEMBERSHIP,
                                   &socket_table[s].multicastreq,
                                   sizeof(socket_table[s].multicastreq)) < 0) {
                        fprintf(stderr,"error: IGMP JOIN failed for %s on %s (%s)\n", addr, interface_name, strerror(errno));
                        syslog(LOG_ERR,"udpsource: IGMP JOIN failed for %s on %s (%s)\n", addr, interface_name, strerror(errno));
                    }
                } else {
                    fprintf(stderr,"status: unicast interface: %s\n", host);
                }
                break;
            }
        }
    }
    pthread_mutex_unlock(&socket_table_lock);

    if (!registered) {
        fprintf(stderr,"error: no free socket table entries (max %d)\n", UDP_MAX_SOCKETS);
        close(new_socket);
        return -1;
    }

    fprintf(stderr,"status: newly created socket: %d\n", new_socket);
    return new_socket;
}

int socket_udp_read(int udp_socket, uint8_t *buf, int size)
{
    ssize_t bytes;

    bytes = recvfrom(udp_socket, (void*)buf, size, 0, NULL, NULL);

    return (int)bytes;
}

int socket_udp_read_nowait(int udp_socket, uint8_t *buf, int size)
{
    ssize_t bytes;

    bytes = recvfrom(udp_socket, (void*)buf, size, MSG_DONTWAIT, NULL, NULL);

    return (int)bytes;
}

// returns >0 if data is ready, 0 on timeout, -1 on error
// (poll() instead of select(): FD_SET() on a descriptor >= FD_SETSIZE (1024)
//  writes past the end of the fd_set on the stack)
int socket_udp_ready(int udp_socket, int timeout)
{
    struct pollfd pfd;
    int retcode;

    if (udp_socket < 0) {
        return -1;
    }
    pfd.fd = udp_socket;
    pfd.events = POLLIN;
    pfd.revents = 0;

    retcode = poll(&pfd, 1, timeout);
    if (retcode < 0) {
        if (errno == EINTR) {
            return 0;
        }
        return -1;
    }
    if (retcode > 0 && !(pfd.revents & POLLIN)) {
        // POLLERR/POLLNVAL without data
        return -1;
    }
    return retcode;
}
