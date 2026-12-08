/*****************************************************************************
  Copyright (C) 2018-2023 John William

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

console.log('Server-side code running');

const { createLogger, transports, format } = require('winston');
const { execFile } = require('child_process');
const os = require('os');
const express = require('express');
const readLastLines = require('read-last-lines');
const bodyParser = require('body-parser');
const fs = require('fs');
const smi = require('node-nvidia-smi');
const path = require('path');
const app = express();

const networkInterfaces = os.networkInterfaces();

app.use(bodyParser.json());

// serve files from the public directory
app.use(express.static(path.join(__dirname, 'public')));

const logfilename = '/var/log/eventlog.log';

const logger = createLogger({
    format: format.json(),
    transports: [
        new transports.File({
            filename: logfilename
        })
    ]
});

const scanFolder = '/var/tmp/scan';
const configFolder = '/var/tmp/configs';
const statusFolder = '/var/tmp/status';
const apacheFolder = '/var/www/html';

const listenPort = 8080;

// docker and ffprobe are run without a shell (execFile), so nothing taken from a
// request or a config file is ever interpreted by /bin/sh
const commandTimeoutMs = 120000;
const scanTimeoutMs = 30000;

[scanFolder, configFolder, statusFolder].forEach(dir => {
    try {
        fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
        console.error('unable to create ' + dir + ': ' + err.message);
    }
});

function getExtension(filename) {
    var i = filename.lastIndexOf('.');
    return (i < 0) ? '' : filename.substr(i);
}

function seconds_since_epoch() { return Math.floor(Date.now() / 1000); }

function safeJSONParse(text, what) {
    try {
        return JSON.parse(text);
    } catch (err) {
        console.error('invalid JSON in ' + (what || 'data') + ': ' + err.message);
        return null;
    }
}

function readJSONFile(filename) {
    try {
        return safeJSONParse(fs.readFileSync(filename, 'utf8'), filename);
    } catch (err) {
        if (err.code !== 'ENOENT') {
            console.error('unable to read ' + filename + ': ' + err.message);
        }
        return null;
    }
}

// write to a temporary file and rename it, so a reader never sees a partial file
function writeFileAtomic(filename, data, callback) {
    var tmpname = filename + '.tmp' + process.pid;
    fs.writeFile(tmpname, data, (err) => {
        if (err) {
            callback(err);
            return;
        }
        fs.rename(tmpname, filename, (err2) => {
            if (err2) {
                fs.unlink(tmpname, () => {});
            }
            callback(err2);
        });
    });
}

function safeUnlink(filename) {
    try {
        fs.unlinkSync(filename);
    } catch (err) {
        if (err.code !== 'ENOENT') {
            console.error('unable to remove ' + filename + ': ' + err.message);
        }
    }
}

function escapeHtml(value) {
    if (value === undefined || value === null) {
        return '';
    }
    return String(value).replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}

function sendStatus(res, status) {
    var retdata = JSON.stringify({ status: status });
    console.log(retdata);
    res.send(retdata);
}

function report_error(message) {
    console.error(message);
    logger.error({ message: message, source: 'webapp' });
}

function runCommand(file, args, timeoutMs, callback) {
    console.log('running: ' + file + ' ' + args.join(' '));
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, callback);
}

//---------------------------------------------------------------------------
// validation of values that end up on a command line or in a file name
//---------------------------------------------------------------------------

// a service is addressed by its position in the list (1, 2, ...) or by its
// service number (the config file name, seconds since epoch)
function validServiceId(uid) {
    return /^[0-9]{1,12}$/.test(String(uid));
}

function validIpPort(value) {
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/.exec(String(value));
    if (!m) {
        return false;
    }
    for (var i = 1; i <= 4; i++) {
        if (parseInt(m[i], 10) > 255) {
            return false;
        }
    }
    var port = parseInt(m[5], 10);
    return (port >= 1 && port <= 65535);
}

function validInterface(value) {
    // linux interface names: at most 15 characters, no '/' or white space
    return /^[A-Za-z0-9_][A-Za-z0-9_.:@-]{0,14}$/.test(String(value));
}

function validDirectory(value) {
    var dir = String(value);
    if (!/^\/[A-Za-z0-9_.\/-]*$/.test(dir)) {
        return false;
    }
    if (dir.split('/').some(part => part === '..' || part === '.')) {
        return false;
    }
    return path.normalize(dir) !== '/';
}

function validManifestName(value) {
    return /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/.test(String(value));
}

function validResolution(value) {
    return /^[0-9]{2,4}x[0-9]{2,4}$/.test(String(value));
}

// integer within limits, or null
function intInRange(value, min, max) {
    if (value === undefined || value === null || !/^\s*-?[0-9]+\s*$/.test(String(value))) {
        return null;
    }
    var v = parseInt(value, 10);
    if (isNaN(v) || v < min || v > max) {
        return null;
    }
    return v;
}

function valueOrDefault(value, defaultvalue) {
    if (value === undefined || value === null || value === '') {
        return defaultvalue;
    }
    return value;
}

//---------------------------------------------------------------------------

// the config files in list order; the list position (starting at 1) is the
// service index the web page uses
function listConfigFiles() {
    try {
        return fs.readdirSync(configFolder).filter(file => getExtension(file) == '.json');
    } catch (err) {
        console.error('unable to read ' + configFolder + ': ' + err.message);
        return [];
    }
}

function findService(uid) {
    if (!validServiceId(uid)) {
        return null;
    }
    var files = listConfigFiles();
    for (var i = 0; i < files.length; i++) {
        var fileprefix = path.basename(files[i], '.json');
        if ((String(i + 1) === String(uid)) || (fileprefix === String(uid))) {
            return {
                index: i + 1,
                file: files[i],
                fileprefix: fileprefix,
                configfile: configFolder + '/' + files[i],
                statusfile: statusFolder + '/' + files[i],
                lockfile: statusFolder + '/' + fileprefix + '.lock'
            };
        }
    }
    return null;
}

// start the express web server listening on 8080
app.listen(listenPort, () => {
    console.log('listening on ' + listenPort);
});

var cpuIAverage = function(i) {
    var cpu, cpus, idle, total, totalIdle, totalTick, type;
    totalIdle = 0;
    totalTick = 0;
    cpus = os.cpus();
    cpu = cpus[i];
    if (!cpu) {
        return { idle: 0, total: 0 };
    }
    for (type in cpu.times) {
        totalTick += cpu.times[type];
    }
    totalIdle += cpu.times.idle;

    idle = totalIdle / cpus.length;
    total = totalTick / cpus.length;
    return {
        idle: idle,
        total: total
    };
};

var cpuILoadInit = function(index) {
    return function() {
        var start;
        start = cpuIAverage(index);
        return function() {
            var dif, end;
            end = cpuIAverage(index);
            dif = {};
            dif.cpu = index;
            dif.idle = end.idle - start.idle;
            dif.total = end.total - start.total;
            // a load relative to the previous sample, not to boot time
            start = end;
            if (dif.total > 0) {
                dif.percent = 1 - dif.idle / dif.total;
            } else {
                dif.percent = 0;
            }
            dif.percent = Math.round(dif.percent * 100 * 100) / 100;
            return dif;
        };
    };
};

var cpuILoad = (function() {
    var info = [], cpus = os.cpus();
    for (var i = 0, len = cpus.length; i < len; i++) {
        info.push(cpuILoadInit(i)());
    }
    return function() {
        var res = [];
        for (var i = 0, len = info.length; i < len; i++) {
            res.push(info[i]());
        }
        return res;
    };
})();

app.get('/api/v1/thumbnail/:uid', (req, res) => {
    // only the thumbnails fillet writes (/var/www/html/thumbnail<identity>.jpg)
    if (!/^thumbnail[0-9]{1,12}\.jpg$/.test(req.params.uid)) {
        res.sendStatus(404);
        return;
    }
    var thumbnailfile = apacheFolder + '/' + req.params.uid;
    fs.readFile(thumbnailfile, (err, thumbnaildata) => {
        if (err) {
            res.sendStatus(404);
            return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Cache-Control', 'no-store');
        res.end(thumbnaildata);
    });
});

// nvidia-smi is slow (it is a process start each time) and every open browser asks
// for the system information every second - share one answer for a short time
var systemInfoCache = null;
var systemInfoTime = 0;
var systemInfoWaiting = null;
const systemInfoMaxAgeMs = 1500;

function gpu_value(gpus, getter) {
    var values = gpus.map(gpu => {
        try {
            return getter(gpu);
        } catch (err) {
            return undefined;
        }
    }).filter(v => v !== undefined);
    return values.join(', ');
}

function collect_system_information(callback) {
    var answered = false;
    var finish = function(err, data) {
        if (answered) {
            return;
        }
        answered = true;
        clearTimeout(watchdog);

        var obj = {};
        obj.cpuinfo = cpuILoad();
        obj.totalmem = os.totalmem();
        obj.freemem = os.freemem();
        obj.gpucount = 0;
        obj.gpudriver = 'N/A';
        obj.gpudecodeload = 'N/A';
        obj.gpuencodeload = 'N/A';
        obj.gpucudaload = 'N/A';

        if (err) {
            // no NVIDIA driver (software encoding) - still report the cpu information
            console.warn('nvidia-smi: ' + (err.message || err));
        } else {
            try {
                var log = data.nvidia_smi_log;
                var gpus = log.gpu;
                if (gpus && !Array.isArray(gpus)) {
                    gpus = [gpus];
                }
                gpus = gpus || [];
                obj.gpucount = parseInt(log.attached_gpus, 10) || gpus.length;
                obj.gpudriver = log.driver_version;
                if (gpus.length > 0) {
                    obj.gpuname = gpu_value(gpus, g => g.product_name);
                    obj.gpudecodeload = gpu_value(gpus, g => g.utilization.decoder_util);
                    obj.gpuencodeload = gpu_value(gpus, g => g.utilization.encoder_util);
                    obj.gpucudaload = gpu_value(gpus, g => g.utilization.gpu_util);
                }
            } catch (perr) {
                console.warn('unexpected nvidia-smi output: ' + perr.message);
            }
        }
        callback(JSON.stringify(obj));
    };
    // nvidia-smi can hang when a gpu has a problem - answer with the cpu information
    var watchdog = setTimeout(() => finish(new Error('nvidia-smi did not answer')), 10000);
    smi(finish);
}

app.get('/api/v1/system_information', (req, res) => {
    var now = Date.now();
    if (systemInfoCache && (now - systemInfoTime) < systemInfoMaxAgeMs) {
        res.send(systemInfoCache);
        return;
    }
    if (systemInfoWaiting) {
        systemInfoWaiting.push(res);
        return;
    }
    systemInfoWaiting = [res];
    collect_system_information((retdata) => {
        var waiting = systemInfoWaiting;
        systemInfoCache = retdata;
        systemInfoTime = Date.now();
        systemInfoWaiting = null;
        waiting.forEach(r => r.send(retdata));
    });
});

app.get('/api/v1/backup_services', (req, res) => {
    var files = listConfigFiles();
    var archiver = require('archiver');
    var zip = archiver('zip');

    zip.on('error', function(err) {
        console.error('backup failed: ' + err.message);
        if (!res.headersSent) {
            res.status(500).send({error: err.message});
        } else {
            res.end();
        }
    });

    zip.on('end', function() {
        console.log('zip file done - wrote %d bytes', zip.pointer());
    });

    res.attachment('backup.zip');
    zip.pipe(res);

    files.forEach(file => {
        var fullfile = configFolder + '/' + file;
        console.log('zipping ', fullfile);
        zip.file(fullfile, { name: file });
    });
    zip.finalize();
});

app.get('/api/v1/get_service_count', (req, res) => {
    res.send(JSON.stringify({ services: listConfigFiles().length }));
});

app.get('/api/v1/get_scan_data', (req, res) => {
    var address = req.query.address;
    var empty = JSON.stringify({ sources: [] });

    if (address === undefined || address === null || address === '' || !validIpPort(address)) {
        res.send(empty);
        return;
    }

    var parsedconfig = readJSONFile(scanFolder + '/' + address + '_simple.json');
    if (parsedconfig && Array.isArray(parsedconfig.sources)) {
        res.send(JSON.stringify(parsedconfig));
    } else {
        res.send(empty);
    }
});

app.get('/api/v1/get_repackage_page', (req, res) => {
    var html = '';
    var i;

    html += '<div class="form-section">';
    html += '<div class="form-section-title">Add A New Source For Stream Repackaging</div>';
    html += '<div class="form-grid">';
    html += '<div class="form-group">';
    html += '<label class="form-label" for="repackage_sourcename">Channel Name</label>';
    html += '<input class="form-input" type="text" id="repackage_sourcename" name="repackage_sourcename" placeholder="XYZ Sports Network"/>';
    html += '</div>';
    html += '<div class="form-group">';
    html += '<label class="form-label" for="repackage_videosources">Video Sources</label>';
    html += '<select class="form-select" id="repackage_videosources" onchange="update_videosources(this)">';
    for (i = 1; i <= 8; i++) {
        html += '<option value="' + i + '">' + i + (i == 1 ? ' Video Profile' : ' Video Profiles') + '</option>';
    }
    html += '</select>';
    html += '</div>';
    html += '<div class="form-group">';
    html += '<label class="form-label" for="repackage_audiosources">Audio Sources</label>';
    html += '<select class="form-select" id="repackage_audiosources">';
    html += '<option value="1">1 Audio Profile</option>';
    html += '<option value="2">2 Audio Profiles</option>';
    html += '</select>';
    html += '</div>';
    html += '<div class="form-group">';
    html += '<label class="form-label" for="repackage_inputinterface">Network Interface</label>';
    html += '<select class="form-select" id="repackage_inputinterface">';
    Object.keys(networkInterfaces).forEach(prop => {
        html += '<option value="' + escapeHtml(prop) + '">' + escapeHtml(prop) + '</option>';
    });
    html += '</select>';
    html += '</div>';
    html += '</div>';
    html += '</div>';

    res.set('Expires', new Date().toUTCString());
    res.type('html');
    res.send(html);
});

function service_card(configindex, words, fileprefix) {
    var transcode = (words.filletmode == 'transcode');
    var html = '';

    html += '<div class="service-card">';
    html += '<div class="service-header">';
    html += '<div class="service-info">';
    html += '<span class="section-badge">#' + configindex + '</span>';
    html += '<span class="service-type-badge' + (transcode ? '' : ' repackage') + '">' + (transcode ? 'Transcode' : 'Repackage') + '</span>';
    html += '<span class="service-name">' + escapeHtml(words.sourcename) + '</span>';
    html += '</div>';
    html += '<div class="service-state" id="active' + configindex + '"></div>';
    html += '</div>';

    html += '<div class="service-body">';
    html += '<div class="service-content">';
    html += '<div class="thumbnail-container">';
    if (transcode) {
        html += '<div class="thumbnail-placeholder"><div class="thumbnail-placeholder-icon">&#9654;</div>Waiting For Thumbnail</div>';
        html += '<img class="thumbnail-img" src="/api/v1/thumbnail/thumbnail' + fileprefix + '.jpg?=' + new Date().getTime() + '" id="thumbnail' + fileprefix + '" alt="" onload="this.style.visibility=\'visible\'" onerror="this.style.visibility=\'hidden\'"/>';
    } else {
        html += '<div class="thumbnail-placeholder"><div class="thumbnail-placeholder-icon">&#9636;</div>No Thumbnail Available<br>In Repackage Mode</div>';
    }
    html += '</div>';

    html += '<div class="service-details-panel">';
    html += '<div class="service-details">';
    html += '<div class="detail-item"><span class="detail-label">Uptime</span><div class="detail-value" id="uptime' + configindex + '"></div></div>';
    html += '<div class="detail-item"><span class="detail-label">Source</span><div class="detail-value" id="input' + configindex + '"></div></div>';
    html += '<div class="detail-item"><span class="detail-label">Output</span><div class="detail-value"><div id="output' + configindex + '"></div><div id="event' + configindex + '"></div></div></div>';
    html += '<div class="detail-item"><span class="detail-label">Status</span><div class="detail-value" id="statusinfo' + configindex + '"></div></div>';
    html += '</div>';

    // the click handler in client.js uses the id of the clicked element, so the
    // buttons must hold plain text only
    html += '<div class="service-actions">';
    html += '<button class="btn btn-primary" id="start_service' + configindex + '">Start</button>';
    html += '<button class="btn btn-danger" id="stop_service' + configindex + '">Stop</button>';
    html += '<button hidden class="btn btn-warning" id="reset_button' + configindex + '">Reset</button>';
    html += '<button class="btn btn-secondary" id="log' + configindex + '" type="button">Event Log</button>';
    html += '<button class="btn btn-ghost" id="remove' + configindex + '" type="button">Remove Service</button>';
    html += '</div>';
    html += '</div>';

    html += '</div>';
    html += '</div>';
    html += '</div>';
    return html;
}

app.get('/api/v1/get_control_page', (req, res) => {
    var html = '';
    var files = listConfigFiles();

    html += '<div class="section-header">';
    html += '<div class="section-title">Services <span class="section-badge">' + files.length + '</span></div>';
    html += '</div>';

    if (files.length == 0) {
        html += '<div class="empty-state">';
        html += '<div class="empty-state-icon">+</div>';
        html += '<div class="empty-state-title">No Services Configured</div>';
        html += '<div>Use New Transcode Service or New Repackage Service to add one.</div>';
        html += '</div>';
    }

    html += '<div class="services-grid">';
    files.forEach((file, i) => {
        var configindex = i + 1;
        var fileprefix = path.basename(file, '.json');
        var words = readJSONFile(configFolder + '/' + file);
        if (!words) {
            words = { sourcename: file + ' (unreadable configuration)', filletmode: 'repackage' };
        }
        html += service_card(configindex, words, fileprefix);
    });
    html += '</div>';

    res.set('Expires', new Date().toUTCString());
    res.type('html');
    res.send(html);
});

app.get('/api/v1/get_interfaces', (req, res) => {
    res.send(networkInterfaces);
});

app.post('/api/v1/restore_services', (req, res) => {
    res.sendStatus(501);
});

app.get('/api/v1/get_last_error/:uid', (req, res) => {
    res.sendStatus(501);
});

app.get('/api/v1/get_last_success/:uid', (req, res) => {
    res.sendStatus(501);
});

app.get('/api/v1/get_event_log/:uid', (req, res) => {
    readLastLines.read(logfilename, 10)
        .then((lines) => {
            res.send(lines);
        })
        .catch((err) => {
            console.error('unable to read ' + logfilename + ': ' + err.message);
            res.send('');
        });
});

app.post('/api/v1/remove_service/:uid', (req, res) => {
    console.log('received remove source request: ', req.params.uid);

    var service = findService(req.params.uid);
    if (!service) {
        sendStatus(res, 'invalid');
        return;
    }

    // a running service would otherwise keep running (and be restarted by docker
    // at every boot) with nothing left in the web page to stop it
    runCommand('sudo', ['docker', 'rm', '-f', 'livestream' + service.fileprefix], commandTimeoutMs, (err) => {
        if (err) {
            console.log('no container to remove for ' + service.fileprefix);
        }
        safeUnlink(service.statusfile);
        safeUnlink(service.lockfile);
        try {
            fs.unlinkSync(service.configfile);
            sendStatus(res, 'success');
        } catch (uerr) {
            console.error(uerr);
            sendStatus(res, 'failed');
        }
    });
});

app.post('/api/v1/new_service', (req, res) => {
    console.log('received new source request');

    var words = req.body;
    if (!words || typeof words !== 'object' || Array.isArray(words) ||
        (words.filletmode !== 'transcode' && words.filletmode !== 'repackage') ||
        typeof words.sourcename !== 'string' || words.sourcename.length == 0 || words.sourcename.length > 256) {
        res.status(400);
        sendStatus(res, 'invalid');
        return;
    }
    // the page shows the configuration values as html - no markup and no nested objects
    var badvalue = Object.keys(words).find(key => {
        var value = words[key];
        if (value === null || typeof value === 'number' || typeof value === 'boolean') {
            return false;
        }
        return (typeof value !== 'string' || /[<>]/.test(value) || value.length > 1024);
    });
    if (badvalue !== undefined) {
        console.log('new service rejected, invalid value for ' + badvalue);
        res.status(400);
        sendStatus(res, 'invalid');
        return;
    }

    // the service number is the creation time - two services created in the same
    // second get consecutive numbers ('wx' fails if the file exists)
    var servicenum = seconds_since_epoch();
    var data = JSON.stringify(words);
    var attempts = 0;

    var tryWrite = function() {
        var nextconfig = configFolder + '/' + servicenum + '.json';
        fs.writeFile(nextconfig, data, { flag: 'wx' }, (err) => {
            if (err) {
                if (err.code === 'EEXIST' && attempts < 100) {
                    attempts++;
                    servicenum++;
                    tryWrite();
                    return;
                }
                console.error(err);
                res.status(500);
                sendStatus(res, 'failed');
                return;
            }
            console.log('File has been created: ', nextconfig);
            res.send(JSON.stringify({ servicenum: servicenum }));
        });
    };
    tryWrite();
});

app.post('/api/v1/status_update/:uid', (req, res) => {
    if (!validServiceId(req.params.uid) || !req.body || typeof req.body !== 'object') {
        res.sendStatus(400);
        return;
    }

    var nextstatus = statusFolder + '/' + req.params.uid + '.json';

    writeFileAtomic(nextstatus, JSON.stringify(req.body), (err) => {
        if (err) {
            console.error(err);
        }
    });

    res.send(req.body);
});

app.post('/api/v1/signal/:uid', (req, res) => {
    console.log('receive event signal from: ', req.params.uid);
    logger.info(req.body);
    res.send(req.body);
});

app.post('/api/v1/stop_service/:uid', (req, res) => {
    console.log('stop button pressed: ', req.params.uid);

    var service = findService(req.params.uid);
    if (!service) {
        sendStatus(res, 'invalid');
        return;
    }

    fs.closeSync(fs.openSync(service.lockfile, 'w'));
    safeUnlink(service.statusfile);

    runCommand('sudo', ['docker', 'rm', '-f', 'livestream' + service.fileprefix], commandTimeoutMs, (err) => {
        // a status update that was already on its way may have written the file again
        safeUnlink(service.statusfile);
        safeUnlink(service.lockfile);
        if (err) {
            report_error('Unable to stop service ' + service.fileprefix + ': ' + err.message);
            sendStatus(res, 'failed');
        } else {
            console.log('Stopped and Removed Docker container');
            sendStatus(res, 'success');
        }
    });
});

function manifest_settings(words) {
    var settings = {
        manifestdirectory: valueOrDefault(words.manifestdirectory, apacheFolder + '/hls'),
        hlsmanifest: valueOrDefault(words.hlsmanifest, 'master.m3u8'),
        fmp4manifest: valueOrDefault(words.fmp4manifest, 'masterfmp4.m3u8'),
        dashmanifest: valueOrDefault(words.dashmanifest, 'master.mpd')
    };
    if (!validDirectory(settings.manifestdirectory)) {
        return { error: 'invalid manifest directory' };
    }
    if (!validManifestName(settings.hlsmanifest) || !validManifestName(settings.fmp4manifest) || !validManifestName(settings.dashmanifest)) {
        return { error: 'invalid manifest file name' };
    }
    return settings;
}

function docker_run_args(fileprefix, manifestdirectory, gpu) {
    var args = ['docker', 'run', '-itd', '--net=host', '--name', 'livestream' + fileprefix,
                '--restart=unless-stopped', '--log-opt', 'max-size=25m',
                '-v', '/var/tmp:/var/tmp',
                '-v', configFolder + ':' + configFolder,
                '-v', statusFolder + ':' + statusFolder];
    if (gpu) {
        args.push('-e', 'NVIDIA_DRIVER_CAPABILITIES=all', '-e', 'NVIDIA_VISIBLE_DEVICES=all', '--gpus', 'all');
    }
    args.push('-v', manifestdirectory + ':' + manifestdirectory,
              '-v', apacheFolder + ':' + apacheFolder);
    return args;
}

// returns { args: [...] } or { error: 'reason' }
function repackage_command(words, fileprefix) {
    var videosources = intInRange(words.videosources, 1, 8);
    var audiosources = intInRange(words.audiosources, 1, 2);
    var i;

    if (videosources === null || audiosources === null) {
        return { error: 'invalid number of sources' };
    }
    var vip = [];
    for (i = 1; i <= videosources; i++) {
        if (!validIpPort(words['source_video' + i])) {
            return { error: 'invalid video source ' + i };
        }
        vip.push(words['source_video' + i]);
    }
    var aip = [];
    for (i = 1; i <= audiosources; i++) {
        if (!validIpPort(words['source_audio' + i])) {
            return { error: 'invalid audio source ' + i };
        }
        aip.push(words['source_audio' + i]);
    }
    if (!validInterface(words.inputinterface)) {
        return { error: 'invalid network interface' };
    }
    var manifest = manifest_settings(words);
    if (manifest.error) {
        return manifest;
    }

    var args = docker_run_args(fileprefix, manifest.manifestdirectory, false);
    args.push('dockerfillet_repackage', '/usr/bin/fillet_repackage',
              '--vsources', String(videosources), '--asources', String(audiosources),
              '--vip', vip.join(','), '--aip', aip.join(','),
              '--interface', words.inputinterface,
              '--manifest', manifest.manifestdirectory,
              '--identity', fileprefix);

    var windowsize = intInRange(words.windowsize, 1, 1000);
    var segmentsize = intInRange(words.segmentsize, 1, 60);
    if (windowsize !== null) {
        args.push('--window', String(windowsize));
    }
    if (segmentsize !== null) {
        args.push('--segment', String(segmentsize));
    }
    if (words.enablehls === 'on') {
        args.push('--hls');
    }
    if (words.enabledash === 'on') {
        args.push('--dash');
    }
    if (words.enablehls !== 'on' && words.enabledash !== 'on') {
        return { error: 'neither HLS nor DASH output is enabled' };
    }
    args.push('--manifest-hls', manifest.hlsmanifest,
              '--manifest-fmp4', manifest.fmp4manifest,
              '--manifest-dash', manifest.dashmanifest);
    return { args: args };
}

function transcode_command(words, fileprefix) {
    var resolutions = [];
    var bitrates = [];
    var i;

    // outputs are used in order and the list ends at the first one without a bitrate
    for (i = 1; i <= 4; i++) {
        var bitrate = intInRange(words['video_bitrate' + i], 1, 100000);
        if (!bitrate) {
            break;
        }
        if (!validResolution(words['outputresolution' + i])) {
            return { error: 'invalid resolution for output ' + i };
        }
        resolutions.push(words['outputresolution' + i]);
        bitrates.push(String(bitrate));
    }
    if (bitrates.length == 0) {
        return { error: 'no video outputs are configured' };
    }

    var codec = words.videocodec;
    if (codec !== 'h264' && codec !== 'hevc') {
        return { error: 'invalid video codec' };
    }
    // fillet exits at once without an output (docker would restart it forever)
    if (words.enablehls !== 'on' && words.enabledash !== 'on') {
        return { error: 'neither HLS nor DASH output is enabled' };
    }
    var windowsize = intInRange(words.windowsize, 1, 1000);
    var segmentsize = intInRange(words.segmentsize, 1, 60);
    if (windowsize === null || segmentsize === null) {
        return { error: 'invalid window or segment size' };
    }
    var quality = intInRange(valueOrDefault(words.videoquality, 0), 0, 3);
    var audiobitrate = intInRange(valueOrDefault(words.audiobitrate, 128), 16, 512);
    if (quality === null || audiobitrate === null) {
        return { error: 'invalid video quality or audio bitrate' };
    }
    if (!validIpPort(words.ipaddr_primary)) {
        return { error: 'invalid source address' };
    }
    if (!validInterface(words.inputinterface1)) {
        return { error: 'invalid network interface' };
    }
    var manifest = manifest_settings(words);
    if (manifest.error) {
        return manifest;
    }

    var astreams = intInRange(words.audiosources, 1, 2);
    if (astreams === null) {
        astreams = 1;
    }
    // older versions of the web page saved the gpu as "gpuselet"; "Default" is -1,
    // which fillet does not accept, so it means the first gpu
    var gpuselect = intInRange(valueOrDefault(words.gpuselect, words.gpuselet), -1, 63);
    if (gpuselect === null || gpuselect < 0) {
        gpuselect = 0;
    }
    var selectedstream1 = intInRange(words.selectedstream1, 0, 65535);
    if (selectedstream1 === null) {
        selectedstream1 = 0;
    }

    // enablestereo on by default for now
    // aspect not currently set
    var args = docker_run_args(fileprefix, manifest.manifestdirectory, true);
    args.push('dockerfillet_transcode', '/usr/bin/fillet_transcode',
              '--sources', '1',
              '--window', String(windowsize),
              '--segment', String(segmentsize),
              '--transcode',
              '--gpu', String(gpuselect),
              '--outputs', String(bitrates.length),
              '--vcodec', codec,
              '--resolutions', resolutions.join(','),
              '--vrate', bitrates.join(','),
              '--acodec', 'aac',
              '--arate', String(audiobitrate),
              '--aspect', '16:9');
    if (words.enablehls === 'on' && words.enablescte35 === 'on') {
        args.push('--scte35');
    }
    args.push('--quality', String(quality),
              '--stereo',
              '--ip', words.ipaddr_primary,
              '--interface', words.inputinterface1,
              '--manifest', manifest.manifestdirectory,
              '--select', String(selectedstream1),
              '--identity', fileprefix);
    if (words.enablehls === 'on') {
        args.push('--hls');
    }
    if (words.enabledash === 'on') {
        args.push('--dash');
    }
    args.push('--astreams', String(astreams),
              '--manifest-hls', manifest.hlsmanifest,
              '--manifest-fmp4', manifest.fmp4manifest,
              '--manifest-dash', manifest.dashmanifest);
    return { args: args };
}

app.post('/api/v1/start_service/:uid', (req, res) => {
    console.log({clickTime: new Date()});
    console.log('start button pressed: ', req.params.uid);

    var service = findService(req.params.uid);
    if (!service) {
        sendStatus(res, 'invalid');
        return;
    }

    var words = readJSONFile(service.configfile);
    if (!words) {
        report_error('Unable to start service ' + service.fileprefix + ': the configuration can not be read');
        sendStatus(res, 'invalid');
        return;
    }
    console.log('this service maps to current file: ', service.configfile);

    var command;
    if (words.filletmode === 'repackage') {
        command = repackage_command(words, service.fileprefix);
    } else if (words.filletmode === 'transcode') {
        command = transcode_command(words, service.fileprefix);
    } else {
        // srtcaller, srtlistener and srtrendezvous are not implemented
        command = { error: 'unsupported mode ' + String(words.filletmode) };
    }
    if (command.error) {
        report_error('Unable to start service ' + service.fileprefix + ' (' + words.sourcename + '): ' + command.error);
        sendStatus(res, 'invalid');
        return;
    }

    fs.closeSync(fs.openSync(service.lockfile, 'w'));
    runCommand('sudo', command.args, commandTimeoutMs, (err, stdout, stderr) => {
        safeUnlink(service.lockfile);
        if (err) {
            report_error('Unable to start service ' + service.fileprefix + ': ' + String(stderr || err.message).trim());
            sendStatus(res, 'failed');
        } else {
            console.log('Started Docker container');
            sendStatus(res, 'success');
        }
    });
});

function scan_response_video(streamindex, avtype, codec, width, height, framerate, bitrate, pid) {
    this.streamindex = streamindex;
    this.avtype = avtype;
    this.codec = codec;
    this.width = width;
    this.height = height;
    this.framerate = framerate;
    this.bitrate = bitrate;
    this.pid = pid;
}

function scan_response_audio(streamindex, avtype, codec, channels, samplerate, bitrate, pid) {
    this.streamindex = streamindex;
    this.avtype = avtype;
    this.codec = codec;
    this.channels = channels;
    this.samplerate = samplerate;
    this.bitrate = bitrate;
    this.pid = pid;
}

app.post('/api/v1/scan', (req, res) => {
    var address = req.query.address;
    console.log('scan address: ' + JSON.stringify(address) + ' interface: ' + JSON.stringify(req.query.intf));

    if (!validIpPort(address)) {
        sendStatus(res, 'invalid');
        return;
    }

    // ffprobe's udp timeout is in microseconds - give up after 10 seconds without data,
    // and kill it if it is still running after scanTimeoutMs
    var args = ['-v', 'quiet', '-timeout', '10000000', '-print_format', 'json',
                '-show_format', '-show_programs', 'udp://' + address + '?reuse=1'];

    runCommand('ffprobe', args, scanTimeoutMs, (err, stdout) => {
        if (err) {
            console.log('Unable to run ffprobe: ' + err.message);
            sendStatus(res, 'failed');
            return;
        }

        var parsed_data = safeJSONParse(stdout, 'ffprobe output');
        if (!parsed_data || !Array.isArray(parsed_data.programs)) {
            sendStatus(res, 'failed');
            return;
        }

        var programdata = [];
        var descriptivedata = [];

        parsed_data.programs.forEach(program => {
            var streams = [];
            var sources = 'ID:' + program.program_num;
            var programstreams = Array.isArray(program.streams) ? program.streams : [];

            programstreams.forEach((stream, s) => {
                var codec_name = stream.codec_name;
                var codec_type = stream.codec_type;

                if (codec_type === 'video') {
                    sources += ' ' + codec_name + ' @ ' + stream.width + 'x' + stream.height + ' ' + stream.avg_frame_rate + ' fps ';
                    streams.push(new scan_response_video(s, codec_type, codec_name, stream.width, stream.height, stream.avg_frame_rate, stream.bit_rate, stream.id));
                } else if (codec_type === 'audio') {
                    var channels = stream.channels;
                    if (channels == 1) {
                        sources += '[' + codec_name + ' @ mono ' + stream.sample_rate + 'Hz] ';
                    } else if (channels == 2) {
                        sources += '[' + codec_name + ' @ stereo ' + stream.sample_rate + 'Hz] ';
                    } else {
                        sources += '[' + codec_name + ' @ 5.1 ' + stream.sample_rate + 'Hz] ';
                    }
                    streams.push(new scan_response_audio(s, codec_type, codec_name, channels, stream.sample_rate, stream.bit_rate, stream.id));
                }
            });
            descriptivedata.push(sources);
            programdata.push(streams);
        });

        var retdata = JSON.stringify({ scan_result: programdata });
        var nextscan = scanFolder + '/' + address + '.json';
        var nextscan2 = scanFolder + '/' + address + '_simple.json';

        writeFileAtomic(nextscan, retdata, (werr) => {
            if (werr) {
                console.error(werr);
            }
        });
        // the page asks for the simple version as soon as this request returns
        writeFileAtomic(nextscan2, JSON.stringify({ sources: descriptivedata }), (werr) => {
            if (werr) {
                console.error(werr);
            }
            res.send(retdata);
        });
    });
});

function listed_service(serviceindex, servicenum) {
    this.serviceindex = serviceindex;
    this.servicenum = servicenum;
}

app.get('/api/v1/list_services', (req, res) => {
    var services = listConfigFiles().map((file, i) => new listed_service(i + 1, path.basename(file, '.json')));
    res.send(JSON.stringify({ service_list: services }));
});

function output_stream(height, width, video_bitrate) {
    this.height = height;
    this.width = width;
    this.video_bitrate = video_bitrate;
}

function input_stream(ip, port, input_interface, bitrate) {
    this.ip = ip;
    this.port = port;
    this.input_interface = input_interface;
    this.bitrate = bitrate;
}

// status of a running service, from the status file fillet posts
function status_from_fillet(words) {
    var obj = {};
    var current_output;
    var current_input;

    obj.uptime = words.data.system.uptime;
    if (words.data.system["transcoding"] == 0) {
        obj.filletmode = "repackage";

        var vstreams = [];
        var astreams = [];
        var local_input_interface;

        for (current_input = 0; current_input < words.data.vstreams.length; current_input++) {
            var vstream = words.data.vstreams[current_input];
            local_input_interface = vstream["interface"];
            vstreams.push(new input_stream(vstream["source-ip"], vstream["port"], local_input_interface, vstream["bitrate"]));
        }
        obj.vstreams = vstreams;

        for (current_input = 0; current_input < words.data.astreams.length; current_input++) {
            var astream = words.data.astreams[current_input];
            local_input_interface = astream["interface"];
            astreams.push(new input_stream(astream["source-ip"], astream["port"], local_input_interface, astream["bitrate"]));
        }
        obj.astreams = astreams;

        obj.input_interface = local_input_interface;

        obj.video_synchronizer_entries = words.data.system["video-synchronizer-entries"];
        obj.audio_synchronizer_entries = words.data.system["audio-synchronizer-entries"];
        obj.current_video_time = words.data.system["current-video-time"];
        obj.current_audio_time = words.data.system["current-audio-time"];
        obj.source_video_codec = words.data.system["source-video-codec"];
        obj.source_audio_codec = words.data.system["source-audio-codec"];
    } else {
        obj.filletmode = "transcode";
        obj.input_interface = words.data.source["interface"];
        obj.source_ip = words.data.source.stream0["source-ip"];
        obj.stream_select = words.data.source["stream-select"];
        obj.source_width = words.data.source.width;
        obj.source_height = words.data.source.height;
        obj.fpsnum = words.data.source.fpsnum;
        obj.fpsden = words.data.source.fpsden;
        obj.aspectnum = words.data.source.aspectnum;
        obj.aspectden = words.data.source.aspectden;
        obj.videomediatype = words.data.source.videomediatype;
        obj.audiomediatype0 = words.data.source.audiomediatype0;
        obj.audiomediatype1 = words.data.source.audiomediatype1;
        obj.audiochannelsinput0 = words.data.source.audiochannelsinput0;
        obj.audiochannelsinput1 = words.data.source.audiochannelsinput1;
        obj.audiochannelsoutput0 = words.data.source.audiochannelsoutput0;
        obj.audiochannelsoutput1 = words.data.source.audiochannelsoutput1;
        obj.audiosamplerate0 = words.data.source.audiosamplerate0;
        obj.audiosamplerate1 = words.data.source.audiosamplerate1;
        obj.gpu = words.data.system["gpu"];
        obj.video_codec = words.data.system.codec;
        obj.video_profile = words.data.system.profile;
        obj.video_quality = words.data.system.quality;
        obj.latency = words.data.system.latency;

        obj.outputs = words.data.output.outputs;

        var streams = [];
        for (current_output = 0; current_output < words.data.output.outputs; current_output++) {
            var outputstream = words.data.output['stream' + current_output];
            streams.push(new output_stream(outputstream["output-height"], outputstream["output-width"], outputstream["video-bitrate"]));
        }

        obj.output_streams = streams;
        obj.video_bitrate = words.data.source.stream0["video-bitrate"];
        obj.video_frames = words.data.source.stream0["video-received-frames"];
    }

    obj.input_signal = words.data.system["input-signal"];

    obj.window_size = words.data.system["window-size"];
    obj.segment_length = words.data.system["segment-length"];
    obj.hls_active = words.data.system["hls-active"];
    obj.dash_active = words.data.system["dash-fmp4-active"];

    obj.source_interruptions = words.data.system["source-interruptions"];
    obj.source_errors = words.data.system["source-errors"];
    obj.error_count = words.data.system.error_count;
    obj.transcoding = words.data.system.transcoding;
    obj.scte35 = words.data.system.scte35;

    obj.version = words.version;
    return obj;
}

// status of a stopped service, from its configuration
function status_from_config(words) {
    var obj = {};

    obj.filletmode = words.filletmode;
    obj.uptime = -1;
    obj.input_signal = 0;
    if (words.filletmode == "transcode") {
        obj.input_interface = words.inputinterface1;
        obj.source_ip = words.ipaddr_primary;
        obj.source_width = 0;
        obj.source_height = 0;
        obj.fpsnum = 0;
        obj.fpsden = 0;
        obj.aspectnum = 0;
        obj.aspectden = 0;
        obj.videomediatype = 0;
        obj.audiomediatype0 = 0;
        obj.audiomediatype1 = 0;
        obj.audiochannelsinput0 = 0;
        obj.audiochannelsinput1 = 0;
        obj.audiochannelsoutput0 = 0;
        obj.audiochannelsoutput1 = 0;
        obj.audiosamplerate0 = 48000;
        obj.audiosamplerate1 = 0;
        obj.gpu = 0;
        obj.window_size = words.windowsize;
        obj.segment_length = words.segmentsize;
        obj.hls_active = 0;
        obj.dash_active = 0;
        obj.video_codec = 0;
        obj.video_profile = 0;
        obj.video_quality = 0;
        obj.stream_select = 0;
        obj.source_interruptions = 0;
        obj.source_errors = 0;
        obj.error_count = 0;
        obj.transcoding = 1;
        obj.scte35 = 0;
        obj.video_bitrate = 0;
        obj.video_frames = 0;
        obj.outputs = 0;
        obj.version = "";
    } else {
        obj.input_interface = words.inputinterface;
        obj.videosources = words.videosources;
        obj.audiosources = words.audiosources;
        obj.repackage_source_video1 = words.source_video1;
        obj.repackage_source_video2 = words.source_video2;
        obj.repackage_source_video3 = words.source_video3;
        obj.repackage_source_video4 = words.source_video4;
        obj.repackage_source_video5 = words.source_video5;
        obj.repackage_source_video6 = words.source_video6;
        obj.repackage_source_video7 = words.source_video7;
        obj.repackage_source_video8 = words.source_video8;
        obj.repackage_source_audio1 = words.source_audio1;
        obj.repackage_source_audio2 = words.source_audio2;
        obj.hls_active = words.enablehls;
        obj.dash_active = words.enabledash;
        obj.window_size = words.windowsize;
        obj.segment_length = words.segmentsize;
        obj.scte35 = words.enablescte35;
        obj.outputs = 0;
        obj.version = "";
    }
    obj.output_streams = 0;
    return obj;
}

app.get('/api/v1/get_service_status/:uid', (req, res) => {
    var service = findService(req.params.uid);
    if (!service) {
        console.log('service was not found ', req.params.uid);
        res.sendStatus(404);  // service not found
        return;
    }

    if (fs.existsSync(service.lockfile)) {
        // being started or stopped
        res.sendStatus(503);
        return;
    }

    var obj = null;
    if (fs.existsSync(service.statusfile)) {
        var words = readJSONFile(service.statusfile);
        if (words) {
            try {
                obj = status_from_fillet(words);
            } catch (err) {
                console.error('incomplete status for ' + service.fileprefix + ': ' + err.message);
                res.sendStatus(503);
                return;
            }
        }
    } else {
        var config = readJSONFile(service.configfile);
        if (config) {
            obj = status_from_config(config);
        }
    }

    if (!obj) {
        res.sendStatus(503);
        return;
    }
    res.status(200);
    res.send(JSON.stringify(obj));
});
