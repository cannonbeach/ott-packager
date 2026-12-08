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
#include <string.h>
#include <pthread.h>

#include "dataqueue.h"

typedef struct _dataqueue_node_struct
{
    struct _dataqueue_node_struct  *prev;
    struct _dataqueue_node_struct  *next;
    dataqueue_message_struct       *message;
} dataqueue_node_struct;

// note: the previous version also created a 16384 entry memory pool per queue
// that was never used (the nodes are malloc()ed), that wasted ~0.5MB per queue
// and its destruction triggered a double free in memory_destroy()
typedef struct _queue_struct
{
    int                            count;
    dataqueue_node_struct          *tail;
    dataqueue_node_struct          *head;
    pthread_mutex_t                reflock;
} queue_struct;

static void dataqueue_free_nodes(queue_struct *message_queue)
{
    dataqueue_node_struct *node = message_queue->head;

    while (node) {
        dataqueue_node_struct *next = node->next;
        free(node);
        node = next;
    }
    message_queue->head = NULL;
    message_queue->tail = NULL;
    message_queue->count = 0;
}

int dataqueue_count(void *queue)
{
    return dataqueue_get_size(queue);
}

int dataqueue_reset(void *queue)
{
    queue_struct *message_queue = (queue_struct *)queue;

    if (!message_queue) {
        return -1;
    }

    // the messages themselves are owned by the caller
    pthread_mutex_lock(&message_queue->reflock);
    dataqueue_free_nodes(message_queue);
    pthread_mutex_unlock(&message_queue->reflock);

    return 0;
}

void *dataqueue_create(void)
{
    queue_struct *message_queue = (queue_struct *)calloc(1, sizeof(queue_struct));

    if (!message_queue) {
        return NULL;
    }

    if (pthread_mutex_init(&message_queue->reflock, NULL) != 0) {
        free(message_queue);
        return NULL;
    }

    return message_queue;
}

int dataqueue_destroy(void *queue)
{
    queue_struct *message_queue = (queue_struct *)queue;
    if (!message_queue) {
        return -1;
    }

    // release the queue nodes that are left, the messages are owned by the caller
    dataqueue_free_nodes(message_queue);
    pthread_mutex_destroy(&message_queue->reflock);
    free(message_queue);

    return 0;
}

int dataqueue_get_size(void *queue)
{
    queue_struct *message_queue = (queue_struct *)queue;
    int got_size = 0;

    if (!message_queue) {
        return -1;
    }
    pthread_mutex_lock(&message_queue->reflock);
    got_size = message_queue->count;
    pthread_mutex_unlock(&message_queue->reflock);

    return got_size;
}

int dataqueue_put_back(void *queue, dataqueue_message_struct *message)
{
    queue_struct *message_queue = (queue_struct *)queue;
    dataqueue_node_struct *new_node;

    if (!message_queue) {
        return -1;
    }

    new_node = (dataqueue_node_struct*)malloc(sizeof(dataqueue_node_struct));
    if (!new_node) {
        return -1;
    }
    new_node->message = message;
    new_node->next = NULL;

    pthread_mutex_lock(&message_queue->reflock);
    new_node->prev = message_queue->tail;
    if (message_queue->tail) {
        message_queue->tail->next = new_node;
    } else {
        message_queue->head = new_node;
    }
    message_queue->tail = new_node;
    message_queue->count++;
    pthread_mutex_unlock(&message_queue->reflock);

    return 0;
}

int dataqueue_put_front(void *queue, dataqueue_message_struct *message)
{
    queue_struct *message_queue = (queue_struct *)queue;
    dataqueue_node_struct *new_node;

    if (!message_queue) {
        return -1;
    }

    new_node = (dataqueue_node_struct*)malloc(sizeof(dataqueue_node_struct));
    if (!new_node) {
        return -1;
    }
    new_node->message = message;
    new_node->prev = NULL;

    pthread_mutex_lock(&message_queue->reflock);
    new_node->next = message_queue->head;
    if (message_queue->head) {
        message_queue->head->prev = new_node;
    } else {
        message_queue->tail = new_node;
    }
    message_queue->head = new_node;
    message_queue->count++;
    pthread_mutex_unlock(&message_queue->reflock);

    return 0;
}

dataqueue_message_struct *dataqueue_take_back(void *queue)
{
    queue_struct *message_queue = (queue_struct *)queue;
    dataqueue_node_struct *current_node = NULL;
    dataqueue_message_struct *return_message = NULL;

    if (!message_queue) {
        return NULL;
    }

    pthread_mutex_lock(&message_queue->reflock);
    if (message_queue->tail) {
        current_node = message_queue->tail;
        message_queue->tail = current_node->prev;
        if (message_queue->tail) {
            message_queue->tail->next = NULL;
        } else {
            message_queue->head = NULL;
        }
        message_queue->count--;
        return_message = current_node->message;
    }
    pthread_mutex_unlock(&message_queue->reflock);

    free(current_node);

    return return_message;
}

dataqueue_message_struct *dataqueue_take_front(void *queue)
{
    queue_struct *message_queue = (queue_struct *)queue;
    dataqueue_node_struct *current_node = NULL;
    dataqueue_message_struct *return_message = NULL;

    if (!message_queue) {
        return NULL;
    }

    pthread_mutex_lock(&message_queue->reflock);
    if (message_queue->head) {
        current_node = message_queue->head;
        message_queue->head = current_node->next;
        if (message_queue->head) {
            message_queue->head->prev = NULL;
        } else {
            message_queue->tail = NULL;
        }
        message_queue->count--;
        return_message = current_node->message;
    }
    pthread_mutex_unlock(&message_queue->reflock);

    free(current_node);

    return return_message;
}
