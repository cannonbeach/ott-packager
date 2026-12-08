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

#include <stdio.h>
#include <stdlib.h>
#include <syslog.h>
#include <string.h>
#include <stdint.h>
#include <pthread.h>

#include "mempool.h"

/*
 * Two kinds of pools are supported:
 *
 *  size > 0  : one contiguous allocation of "count" fixed size slots
 *  size == 0 : "count" slots that are malloc()ed on demand with the size
 *              requested by memory_take() and free()d by memory_return()
 *
 * Every buffer handed out is preceded by a small header that records the
 * owning pool and the slot index.  This makes memory_return() O(1) for both
 * kinds of pools (the size == 0 pools used to do a linear scan under the
 * lock on every return) and lets us detect buffers that are returned to the
 * wrong pool or returned twice.  The header is 16 bytes so returned buffers
 * keep the 16 byte alignment malloc() provides on x86_64 (it used to be
 * 4 bytes which left 64-bit fields in the pooled structures misaligned).
 */

#define MEMORY_RESERVED      16
#define MEMORY_MAGIC         0x4d504f4fU   /* "MPOO" */

typedef struct _memory_header_struct
{
    uint32_t                   index;
    uint32_t                   magic;
    void                       *pool;
} memory_header_struct;

typedef struct _memory_struct
{
    int                        disponible;
    int                        owner;
    uint8_t                    *memory;     /* start of the slot (header) */
} memory_struct;

typedef struct _memory_pool_struct
{
    int                        count;
    int                        size;        /* requested buffer size (0 = on demand) */
    size_t                     stride;      /* header + rounded buffer size for size > 0 */
    int                        pos;
    pthread_mutex_t            reflock;
    memory_struct              *refs;
    uint8_t                    *data;
} memory_pool_struct;

static void memory_init_slots(memory_pool_struct *memory_pool)
{
    int i;

    memory_pool->pos = 0;
    for (i = 0; i < memory_pool->count; i++) {
        if (memory_pool->size > 0) {
            memory_header_struct *header;
            uint8_t *slot = memory_pool->data + ((size_t)i * memory_pool->stride);

            header = (memory_header_struct*)slot;
            header->index = (uint32_t)i;
            header->magic = MEMORY_MAGIC;
            header->pool = memory_pool;
            memory_pool->refs[i].memory = slot;
        } else {
            memory_pool->refs[i].memory = NULL;
        }
        memory_pool->refs[i].owner = 0;
        memory_pool->refs[i].disponible = 1;
    }
}

int memory_reset(void *pool)
{
    memory_pool_struct *memory_pool = (memory_pool_struct *)pool;
    int i;

    if (!memory_pool) {
        return -1;
    }

    pthread_mutex_lock(&memory_pool->reflock);
    if (memory_pool->size > 0) {
        memset(memory_pool->data, 0, (size_t)memory_pool->count * memory_pool->stride);
    } else {
        // release anything that is still outstanding, it will never come back
        for (i = 0; i < memory_pool->count; i++) {
            free(memory_pool->refs[i].memory);
            memory_pool->refs[i].memory = NULL;
        }
    }
    memory_init_slots(memory_pool);
    pthread_mutex_unlock(&memory_pool->reflock);

    return 0;
}

void *memory_create(int count, int size)
{
    memory_pool_struct *memory_pool;

    if (count <= 0 || size < 0) {
        return NULL;
    }

    memory_pool = (memory_pool_struct *)calloc(1, sizeof(memory_pool_struct));
    if (!memory_pool) {
        return NULL;
    }

    memory_pool->refs = (memory_struct*)calloc((size_t)count, sizeof(memory_struct));
    if (!memory_pool->refs) {
        free(memory_pool);
        return NULL;
    }

    memory_pool->count = count;
    memory_pool->size = size;
    if (size > 0) {
        size_t rounded = ((size_t)size + (MEMORY_RESERVED-1)) & ~((size_t)MEMORY_RESERVED-1);
        memory_pool->stride = rounded + MEMORY_RESERVED;
        memory_pool->data = (uint8_t*)calloc((size_t)count, memory_pool->stride);
        if (!memory_pool->data) {
            free(memory_pool->refs);
            free(memory_pool);
            return NULL;
        }
    } else {
        memory_pool->stride = 0;
        memory_pool->data = NULL;
    }

    if (pthread_mutex_init(&memory_pool->reflock, NULL) != 0) {
        free(memory_pool->data);
        free(memory_pool->refs);
        free(memory_pool);
        return NULL;
    }

    memory_init_slots(memory_pool);

    return memory_pool;
}

int memory_destroy(void *pool)
{
    memory_pool_struct *memory_pool = (memory_pool_struct *)pool;

    if (!memory_pool) {
        return -1;
    }

    // For fixed size pools every slot lives inside "data", so a single free()
    // releases all of them (the old code also free()d each slot pointer which
    // was a double free/heap corruption at shutdown).
    //
    // For on-demand pools, buffers that are still outstanding are owned by
    // whoever took them and are intentionally not released here since another
    // thread might still be referencing them during shutdown.
    free(memory_pool->data);
    memory_pool->data = NULL;
    pthread_mutex_destroy(&memory_pool->reflock);
    free(memory_pool->refs);
    memory_pool->refs = NULL;
    free(memory_pool);

    return 0;
}

void *memory_take(void *pool, int owner)
{
    uint8_t *taken = NULL;
    int pos;
    int count;
    int i;
    memory_pool_struct *memory_pool = (memory_pool_struct *)pool;

    if (!memory_pool) {
        return NULL;
    }

    if (memory_pool->size > 0) {
        if (owner > memory_pool->size) {
            syslog(LOG_ERR,"MEMPOOL: requested %d bytes from a pool of %d byte buffers\n", owner, memory_pool->size);
            return NULL;
        }
    } else if (owner <= 0) {
        // malloc(0) may return NULL or a zero length buffer, neither is useful
        owner = 1;
    }

    pthread_mutex_lock(&memory_pool->reflock);
    count = memory_pool->count;
    for (i = 0; i < count; i++) {
        pos = memory_pool->pos;
        memory_pool->pos = (memory_pool->pos + 1) % count;
        if (memory_pool->refs[pos].disponible) {
            if (memory_pool->size > 0) {
                taken = memory_pool->refs[pos].memory + MEMORY_RESERVED;
            } else {
                memory_header_struct *header;
                uint8_t *slot = (uint8_t*)malloc((size_t)owner + MEMORY_RESERVED);
                if (!slot) {
                    // leave the slot available, the caller handles the NULL
                    break;
                }
                header = (memory_header_struct*)slot;
                header->index = (uint32_t)pos;
                header->magic = MEMORY_MAGIC;
                header->pool = memory_pool;
                memory_pool->refs[pos].memory = slot;
                taken = slot + MEMORY_RESERVED;
            }
            memory_pool->refs[pos].disponible = 0;
            memory_pool->refs[pos].owner = owner;
            break;
        }
    }
    pthread_mutex_unlock(&memory_pool->reflock);

    return taken;
}

int memory_return(void *pool, void *memory)
{
    memory_header_struct *header;
    uint8_t *slot;
    uint32_t idx;
    memory_pool_struct *memory_pool = (memory_pool_struct *)pool;
    int valid = 0;

    if (!memory || !memory_pool) {
        return -1;
    }

    slot = (uint8_t*)memory - MEMORY_RESERVED;
    header = (memory_header_struct*)slot;

    pthread_mutex_lock(&memory_pool->reflock);
    idx = header->index;
    if (header->magic == MEMORY_MAGIC &&
        header->pool == memory_pool &&
        idx < (uint32_t)memory_pool->count &&
        memory_pool->refs[idx].memory == slot &&
        memory_pool->refs[idx].disponible == 0) {
        valid = 1;
        memory_pool->refs[idx].disponible = 1;
        if (memory_pool->size == 0) {
            memory_pool->refs[idx].memory = NULL;
            header->magic = 0;  // catch a second return of the same buffer
        }
    }
    pthread_mutex_unlock(&memory_pool->reflock);

    if (!valid) {
        if (memory_pool->size > 0) {
            // fixed size pools never free anything so this is harmless,
            // keep the original behavior of rejecting the request
            syslog(LOG_ERR,"MEMPOOL: ignoring invalid/duplicate return of %p to pool %p\n", memory, pool);
            return -1;
        }
        // returning a buffer that does not belong to this pool (or returning
        // it twice) means the bookkeeping is broken- this is a programming
        // error and continuing would corrupt the heap
        fprintf(stderr,"FATAL ERROR: returning invalid buffer to pool!\n");
        syslog(LOG_ERR,"MEMPOOL: FATAL ERROR: returning invalid buffer %p to pool %p\n", memory, pool);
        _Exit(0);
    }

    if (memory_pool->size == 0) {
        free(slot);
    }

    return 0;
}

int memory_unused(void *pool)
{
    memory_pool_struct *memory_pool = (memory_pool_struct *)pool;

    if (memory_pool) {
        int count;
        int unused = 0;
        int i;

        pthread_mutex_lock(&memory_pool->reflock);
        count = memory_pool->count;
        for (i = 0; i < count; i++) {
            unused += memory_pool->refs[i].disponible;
        }
        pthread_mutex_unlock(&memory_pool->reflock);

        return unused;
    }
    return 0;
}
