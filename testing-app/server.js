const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const VideoSDK = require('videosdk');

const app = express();
const server = http.createServer(app);

server.on('connection', (socket) => {
    socket.setNoDelay(true);
});

const io = new Server(server, {
    transports: ['websocket'],
    pingInterval: 5000,
    pingTimeout: 10000
});

const audioIo = new Server(server, {
    path: '/audio-socket',
    transports: ['websocket'],
    pingInterval: 5000,
    pingTimeout: 10000
});

app.use(express.static('public'));

const sdk = new VideoSDK();

sdk.on('server-log', (log) => console.log('[Python]', log.trim()));
sdk.on('server-error', (err) => console.error('[Python Error]', err.trim()));

io.on('connection', (socket) => {
    console.log('Video connected');

    socket.on('join-meeting', async ({ token, meetingId, name, micEnabled, webcamEnabled }) => {
        try {
            await sdk.join({ token, meetingId, name, micEnabled, webcamEnabled });
        } catch (err) {
            socket.emit('error', { message: err.message });
        }
    });

    socket.on('leave-meeting', () => sdk.leave().catch(() => { }));
    socket.on('toggle-cam', (on) => (on ? sdk.enableWebcam() : sdk.disableWebcam()).catch(() => { }));
    socket.on('toggle-mic', (on) => (on ? sdk.enableMic() : sdk.disableMic()).catch(() => { }));
    socket.on('local-video-frame', (f) => sdk.sendVideoFrame(new Uint8Array(f.data), f.width, f.height));
    socket.on('disconnect', () => console.log('Video disconnected'));
});

let audioFrameCount = 0;
audioIo.on('connection', (socket) => {
    console.log('Audio connected');
    socket.on('local-audio-frame', (f) => {
        audioFrameCount++;
        if (audioFrameCount <= 5 || audioFrameCount % 100 === 0) {
            console.log(`[Node] Audio Frame #${audioFrameCount}, size=${f.bits?.byteLength || 0} bytes`);
        }
        sdk.sendAudioFrame(new Uint8Array(f.bits), f.sampleRate, f.channels);
    });
    socket.on('disconnect', () => console.log('Audio disconnected'));
});

sdk.on('meeting-joined', (d) => io.emit('meeting-joined', { meetingId: d.meetingId, localParticipantId: d.participantId }));
sdk.on('meeting-left', () => io.emit('meeting-left'));
sdk.on('participant-joined', (d) => io.emit('participant-joined', d));
sdk.on('participant-left', (d) => io.emit('participant-left', d));
sdk.on('stream-enabled', (d) => io.emit('stream-enabled', d));
sdk.on('stream-disabled', (d) => io.emit('stream-disabled', d));
sdk.on('video-frame', (f) => {
    const data = f.data instanceof Uint8Array ? Buffer.from(f.data) : f.data;
    io.emit('participant-video-frame', { data, width: f.width, height: f.height, participantId: f.participantId });
});
let incomingAudioCount = 0;
sdk.on('audio-frame', (f) => {
    incomingAudioCount++;
    if (incomingAudioCount % 100 === 0) console.log('[Node] Incoming audio frames from SDK:', incomingAudioCount, 'participant:', f.participantId);
    const bits = f.data instanceof Uint8Array ? Buffer.from(f.data) : f.data;
    audioIo.emit('participant-audio-frame', { bits, sampleRate: f.sampleRate, channels: f.channels, participantId: f.participantId });
});
sdk.on('error', (e) => io.emit('error', e));

sdk.init().then(() => {
    server.listen(3000, () => console.log('App running on http://localhost:3000'));
}).catch((err) => {
    console.error('SDK init failed:', err.message);
    process.exit(1);
});

process.on('SIGINT', () => { sdk.disconnect(); process.exit(0); });