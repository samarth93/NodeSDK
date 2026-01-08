const { parentPort, workerData } = require('worker_threads');
const net = require('net');

const SOCKET_PATH = workerData.socketPath;
const SESSION_ID = workerData.sessionId;
const MESSAGE_TYPE_PIPE_HANDSHAKE = 9;
const MESSAGE_TYPE_AUDIO_FRAME = 8;
const PIPE_TYPE_AUDIO = 1;

let socket = null;
let isConnected = false;
let isHandshakeComplete = false;

function createHandshakeMessage() {
    const sessionIdBytes = Buffer.from(SESSION_ID, 'utf8');
    const payload = Buffer.alloc(2 + sessionIdBytes.length + 2);
    let offset = 0;

    payload.writeUInt8(0x0A, offset++);
    payload.writeUInt8(sessionIdBytes.length, offset++);
    sessionIdBytes.copy(payload, offset);
    offset += sessionIdBytes.length;

    payload.writeUInt8(0x10, offset++);
    payload.writeUInt8(PIPE_TYPE_AUDIO, offset++);

    return payload.subarray(0, offset);
}

function connect() {
    socket = net.createConnection(SOCKET_PATH, () => {
        socket.setNoDelay(true);
        isConnected = true;

        const handshakeData = createHandshakeMessage();
        sendRawMessage(handshakeData, MESSAGE_TYPE_PIPE_HANDSHAKE);
        isHandshakeComplete = true;

        parentPort.postMessage({ type: 'connected' });
    });

    socket.on('error', (err) => {
        isConnected = false;
        isHandshakeComplete = false;
        parentPort.postMessage({ type: 'error', message: err.message });
    });

    socket.on('close', () => {
        isConnected = false;
        isHandshakeComplete = false;
    });
}

function sendRawMessage(data, messageType) {
    if (!socket || !isConnected) return;

    const header = Buffer.alloc(5);
    header.writeUInt32BE(data.length + 1, 0);
    header.writeUInt8(messageType, 4);

    socket.write(header);
    socket.write(data);
}

let audioFramesSent = 0;
function sendAudioFrame(encodedFrameData) {
    if (!isHandshakeComplete) {
        console.log('[AudioWorker] Handshake not complete, dropping frame');
        return;
    }
    audioFramesSent++;
    if (audioFramesSent <= 5 || audioFramesSent % 100 === 0) {
        console.log(`[AudioWorker] Sending frame #${audioFramesSent}, size=${encodedFrameData.length} bytes`);
    }
    sendRawMessage(encodedFrameData, MESSAGE_TYPE_AUDIO_FRAME);
}

parentPort.on('message', (msg) => {
    switch (msg.type) {
        case 'connect':
            connect();
            break;
        case 'audio-frame':
            sendAudioFrame(msg.data);
            break;
        case 'disconnect':
            if (socket) {
                socket.destroy();
                socket = null;
                isConnected = false;
                isHandshakeComplete = false;
            }
            break;
    }
});
