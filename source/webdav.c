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

*******************************************************************************/

#include <sys/types.h>
#include <sys/stat.h>
#include <stdint.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <arpa/inet.h>
#include <syslog.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <stdint.h>
#include "fillet.h"
#include "dataqueue.h"
#include "webdav.h"
#if defined(ENABLE_TRANSCODE)
#include "curl.h"
#endif

static atomic_int webdav_upload_thread_running = 0;
static int webdav_upload_thread_started = 0;
static pthread_t webdav_upload_thread_id;

static void *webdav_upload_thread(void *context);

int start_webdav_threads(fillet_app_struct *core)
{
    if (webdav_upload_thread_started) {
        return 0;
    }
    webdav_upload_thread_running = 1;
    if (pthread_create(&webdav_upload_thread_id, NULL, webdav_upload_thread, (void*)core) != 0) {
        webdav_upload_thread_running = 0;
        syslog(LOG_ERR,"SESSION:%d (WEBDAV) ERROR: unable to start webdav thread\n", core->session_id);
        return -1;
    }
    webdav_upload_thread_started = 1;
    return 0;
}

int stop_webdav_threads(fillet_app_struct *core)
{
    dataqueue_message_struct *msg;

    webdav_upload_thread_running = 0;
    if (webdav_upload_thread_started) {
        pthread_join(webdav_upload_thread_id, NULL);
        webdav_upload_thread_started = 0;
    }
    // return anything still queued
    if (core && core->webdav_queue) {
        while ((msg = (dataqueue_message_struct*)dataqueue_take_back(core->webdav_queue)) != NULL) {
            memory_return(core->fillet_msg_pool, msg);
        }
    }
    return 0;
}

#if defined(ENABLE_TRANSCODE)
int webdav_delete_file(fillet_app_struct *core, char *directory, char *filename)
{
    if (!webdav_upload_thread_running) {
        //buffer_type = WEBDAV_DELETE
        return -1;
    }
    return 0;
}

static size_t read_callback(void *ptr, size_t size, size_t nmemb, void *stream)
{
    if (!webdav_upload_thread_running) {
        // shutting down - abort the transfer
        return CURL_READFUNC_ABORT;
    }
    // (the per-chunk fprintf that used to be here flooded the log on every upload)
    return fread(ptr, size, nmemb, (FILE*)stream);
}

static int seek_callback(void *stream, curl_off_t offset, int origin)
{
    int retcode;
    if (stream) {
        retcode = fseeko((FILE*)stream, (off_t)offset, origin);
        if (retcode == -1) {
            return CURL_SEEKFUNC_CANTSEEK;
        } else {
            return CURL_SEEKFUNC_OK;
        }
    }
    //catchall
    return CURL_SEEKFUNC_FAIL;
}

int webdav_upload_file(fillet_app_struct *core, char *filename)
{
    CURL *curl;
    char authentication_string[MAX_STR_SIZE];
    char cdn_url[MAX_STR_SIZE];
    FILE *stream = NULL;
    char *actual_filename = NULL;
    int successful = 0;
    CURLcode success;
    int retry_count = 0;
    int retcode;
    long http_response;
    struct stat file_stats;
#define MAX_RETRIES 5

    if (!webdav_upload_thread_running) {
        //buffer_type = WEBDAV_UPLOAD
        return -1;
    }

    actual_filename = strrchr(filename,'/');
    if (actual_filename) {
        actual_filename++;
    } else {
        actual_filename = filename;
    }
    if (core->cd->verbose) {
        fprintf(stderr,"status: full filename w/path: %s\n", filename);
        fprintf(stderr,"status: actual filename (no path): %s\n", actual_filename);
    }

    snprintf(authentication_string, MAX_STR_SIZE-1, "%s:%s",
             core->cd->cdn_username,
             core->cd->cdn_password);
    snprintf(cdn_url, MAX_STR_SIZE-1, "%s/%s",
             core->cd->cdn_server,
             actual_filename);

    // every path through this loop increments retry_count or sets successful.
    // (before, a transport error left http_response unset/0 so neither branch
    //  matched and the loop retried forever without any delay)
    while (!successful && retry_count < MAX_RETRIES && webdav_upload_thread_running) {
        if (retry_count > 0) {
            // simple linear backoff: 1s, 2s, 3s, ...
            sleep((unsigned int)retry_count);
        }

        stream = fopen(filename,"rb");
        if (!stream) {
            fprintf(stderr,"error: unable to transfer filename: %s\n", filename);
            //signal- file doesn't exist- error
            return -1;
        }

        retcode = fstat(fileno(stream), &file_stats);
        if (retcode != 0) {
            fprintf(stderr,"error: unable to obtain file stats: %s\n", filename);
            fclose(stream);    // was leaked
            stream = NULL;
            return -1;
        }

        curl = curl_easy_init();
        if (!curl) {
            fprintf(stderr,"error: curl_easy_init failed\n");
            fclose(stream);
            stream = NULL;
            retry_count++;
            continue;
        }

        curl_easy_setopt(curl, CURLOPT_HTTPAUTH, CURLAUTH_ANY);
        curl_easy_setopt(curl, CURLOPT_USERPWD, authentication_string);
        curl_easy_setopt(curl, CURLOPT_UPLOAD, 1L);   // UPLOAD implies PUT for http (CURLOPT_PUT is deprecated)
        curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
        curl_easy_setopt(curl, CURLOPT_VERBOSE, core->cd->verbose ? 1L : 0L);
        curl_easy_setopt(curl, CURLOPT_URL, cdn_url);
        curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 10L);
        // abort a stalled transfer (< 1 byte/s for 30s) instead of hanging the upload thread
        curl_easy_setopt(curl, CURLOPT_LOW_SPEED_LIMIT, 1L);
        curl_easy_setopt(curl, CURLOPT_LOW_SPEED_TIME, 30L);
        curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 1L);
        curl_easy_setopt(curl, CURLOPT_SEEKFUNCTION, seek_callback);
        curl_easy_setopt(curl, CURLOPT_SEEKDATA, (void*)stream);
        curl_easy_setopt(curl, CURLOPT_READFUNCTION, read_callback);
        curl_easy_setopt(curl, CURLOPT_READDATA, (void*)stream);
        curl_easy_setopt(curl, CURLOPT_INFILESIZE_LARGE, (curl_off_t)file_stats.st_size);

        http_response = 0;
        success = curl_easy_perform(curl);
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http_response);

        if (success == CURLE_OK && http_response >= 200 && http_response < 300) {
            double upload_time = 0;
            double upload_speed = 0;

            curl_easy_getinfo(curl, CURLINFO_TOTAL_TIME, &upload_time);
            curl_easy_getinfo(curl, CURLINFO_SPEED_UPLOAD, &upload_speed);
            if (core->cd->verbose) {
                fprintf(stderr,"status: file uploaded successfully on try %d\n", retry_count);
                fprintf(stderr,"status: upload took %.2f seconds\n", upload_time);
                fprintf(stderr,"status: upload rate was %.2fkbytes per second\n", upload_speed / 1024.0);
            }
            successful = 1;
        } else {
            fprintf(stderr,"error: unable to upload file %s (curl:%d %s, http:%ld), retry: %d\n",
                    actual_filename, (int)success, curl_easy_strerror(success), http_response, retry_count);
            retry_count++;
        }
        curl_easy_cleanup(curl);
        fclose(stream);
        stream = NULL;
    }
    if (!successful) {
        fprintf(stderr,"error: unable to upload file %s, no more retries!\n", actual_filename);
        syslog(LOG_ERR,"SESSION:%d (WEBDAV) ERROR: unable to upload file %s\n", core->session_id, actual_filename);
        return -1;
    }

    return 0;
}

int webdav_create_directory(fillet_app_struct *core)
{
    CURL *curl;
    char authentication_string[MAX_STR_SIZE];
    char cdn_url[MAX_STR_SIZE];
    CURLcode success;
    long http_response = 0;

    if (!webdav_upload_thread_running) {
        //buffer_type = WEBDAV_CREATE
        return -1;
    }

    curl = curl_easy_init();
    if (!curl) {
        return -1;
    }

    snprintf(authentication_string, MAX_STR_SIZE-1, "%s:%s",
             core->cd->cdn_username,
             core->cd->cdn_password);
    snprintf(cdn_url, MAX_STR_SIZE-1, "%s/",
             core->cd->cdn_server);

    curl_easy_setopt(curl, CURLOPT_HTTPAUTH, CURLAUTH_ANY);
    curl_easy_setopt(curl, CURLOPT_USERPWD, authentication_string);
    curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, "MKCOL");
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_VERBOSE, core->cd->verbose ? 1L : 0L);
    curl_easy_setopt(curl, CURLOPT_URL, cdn_url);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 10L); // configure?
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, 30L);

    success = curl_easy_perform(curl);
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http_response);

    if (success == CURLE_OK && http_response >= 200 && http_response <= 299) {
        fprintf(stderr,"status: created directory on server: %s http code:%ld\n",
                core->cd->cdn_server,
                http_response);
    } else {
        fprintf(stderr,"error: unable to create directory on server: %s curl:%d http code:%ld\n",
                core->cd->cdn_server,
                (int)success,
                http_response);
        //signal
    }

    curl_easy_cleanup(curl);

    return 0;
}

void *webdav_upload_thread(void *context)
{
    fillet_app_struct *core = (fillet_app_struct*)context;
    dataqueue_message_struct *msg;
    int ret;

    while (webdav_upload_thread_running) {
        msg = (dataqueue_message_struct*)dataqueue_take_back(core->webdav_queue);
        while (!msg && webdav_upload_thread_running) {
            usleep(100000);
            msg = (dataqueue_message_struct*)dataqueue_take_back(core->webdav_queue);
        }
        if (msg && webdav_upload_thread_running) {
            int buffer_type = msg->buffer_type;

            buffer_type = msg->buffer_type;
            if (buffer_type == WEBDAV_DELETE) {
                //tbd
            }

            if (buffer_type == WEBDAV_UPLOAD) {
                ret = webdav_upload_file(core,
                                         msg->smallbuf);
                if (ret < 0) {
                    //we may have already signaled
                }
            }
            if (buffer_type == WEBDAV_CREATE) {
                ret = webdav_create_directory(core);
                if (ret < 0) {
                    //we may have already signaled
                }
            }
        }
        memory_return(core->fillet_msg_pool, msg);
        msg = NULL;
    }

    return NULL;
}
#endif // ENABLE_TRANSCODE

#if !defined(ENABLE_TRANSCODE)
void *webdav_upload_thread(void *context)
{
    return NULL;
}
#endif // !ENABLE_TRANSCODE
