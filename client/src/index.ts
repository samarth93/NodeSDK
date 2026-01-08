import { EventEmitter } from 'events';
import { ChildProcess, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import * as net from 'net';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { Worker } from 'worker_threads';
import * as proto from './proto/generated';

const REQUEST_TIMEOUT = 30000;
const MESSAGE_LENGTH_BYTES = 4;
const SERVER_START_TIMEOUT = 15000;

interface JoinConfig {
    meetingId: string;
    token: string;
    name: string;
    micEnabled?: boolean;
    webcamEnabled?: boolean;
}

interface PendingRequest {
    resolve: (value: any) => void;
    reject: (error: Error) => void;
}

class VideoSDK extends EventEmitter {
    private socketPath: string;
    private sessionId: string;
    private controlSocket: net.Socket | null = null;
    private controlBuffer: Buffer = Buffer.alloc(0);
    private audioWorker: Worker | null = null;
    private videoWorker: Worker | null = null;
    private pythonProcess: ChildProcess | null = null;
    private requestId: number = 0;
    private pending: Map<string, PendingRequest> = new Map();

    constructor() {
        super();
        this.sessionId = randomUUID().substring(0, 8);
        const socketDir = path.join(os.tmpdir(), 'videosdk');
        if (!fs.existsSync(socketDir)) fs.mkdirSync(socketDir, { recursive: true });
        this.socketPath = path.join(socketDir, `${this.sessionId}.sock`);
    }

    async init(): Promise<void> {
        try {
            await this.startPythonServer();
            await this.connectControlPipe();
        } catch (error: any) {
            this.disconnect();
            throw new Error(`SDK Initialization failed: ${error.message}`);
        }
    }

    private async startPythonServer(): Promise<void> {
        return new Promise((resolve, reject) => {
            const serverPath = path.join(__dirname, '..', '..', 'server', 'main.py');
            const venvPython = path.join(__dirname, '..', '..', 'server', 'venv', 'bin', 'python');
            if (!fs.existsSync(serverPath)) return reject(new Error(`Server script not found`));
            const pythonExecutable = fs.existsSync(venvPython) ? venvPython : 'python3.11';
            this.pythonProcess = spawn(pythonExecutable, ['-u', serverPath], {
                env: { ...process.env, VIDEOSDK_SOCKET_PATH: this.socketPath },
                stdio: ['pipe', 'pipe', 'pipe']
            });

            this.pythonProcess.stdout?.on('data', (data) => {
                this.emit('server-log', data.toString());
            });

            this.pythonProcess.stderr?.on('data', (data) => {
                this.emit('server-error', data.toString());
            });

            const timeout = setTimeout(() => {
                this.cleanupProcess();
                reject(new Error(`Server failed to start`));
            }, SERVER_START_TIMEOUT);
            const checkSocket = setInterval(() => {
                if (fs.existsSync(this.socketPath)) {
                    clearInterval(checkSocket);
                    clearTimeout(timeout);
                    resolve();
                }
            }, 200);
            this.pythonProcess.on('error', (err) => {
                clearInterval(checkSocket);
                clearTimeout(timeout);
                reject(err);
            });
        });
    }

    private async connectControlPipe(): Promise<void> {
        return new Promise((resolve, reject) => {
            const connectionTimeout = setTimeout(() => {
                if (this.controlSocket) this.controlSocket.destroy();
                reject(new Error('Socket connection timeout'));
            }, 5000);
            this.controlSocket = net.createConnection(this.socketPath, () => {
                clearTimeout(connectionTimeout);
                this.controlSocket!.setNoDelay(true);
                const handshake = this.createHandshakeBuffer(this.sessionId, 0);
                this.sendControlMessage(handshake, proto.videosdk.MessageType.PIPE_HANDSHAKE);
                this.initMediaWorkers();
                this.emit('connected');
                resolve();
            });
            this.controlSocket.on('error', (err) => {
                clearTimeout(connectionTimeout);
                reject(err);
            });
            this.controlSocket.on('data', (data) => this.handleControlData(data));
            this.controlSocket.on('close', () => this.handleDisconnect());
        });
    }

    private initMediaWorkers(): void {
        const audioWorkerPath = path.join(__dirname, 'audio-worker.js');
        this.audioWorker = new Worker(audioWorkerPath, {
            workerData: { socketPath: this.socketPath, sessionId: this.sessionId }
        });
        this.audioWorker.on('message', (msg) => {
            if (msg.type === 'connected') this.emit('audio-pipe-connected');
        });
        this.audioWorker.postMessage({ type: 'connect' });

        const videoWorkerPath = path.join(__dirname, 'video-worker.js');
        this.videoWorker = new Worker(videoWorkerPath, {
            workerData: { socketPath: this.socketPath, sessionId: this.sessionId }
        });
        this.videoWorker.on('message', (msg) => {
            if (msg.type === 'connected') this.emit('video-pipe-connected');
        });
        this.videoWorker.postMessage({ type: 'connect' });
    }

    private handleControlData(data: Buffer): void {
        this.controlBuffer = Buffer.concat([this.controlBuffer, data]);
        while (this.controlBuffer.length >= MESSAGE_LENGTH_BYTES) {
            const messageLength = this.controlBuffer.readUInt32BE(0);
            const totalBytesNeeded = MESSAGE_LENGTH_BYTES + messageLength;
            if (this.controlBuffer.length >= totalBytesNeeded) {
                const messageType = this.controlBuffer[MESSAGE_LENGTH_BYTES];
                const messageData = this.controlBuffer.subarray(MESSAGE_LENGTH_BYTES + 1, totalBytesNeeded);
                this.controlBuffer = this.controlBuffer.subarray(totalBytesNeeded);
                this.routeMessage(messageType, messageData);
            } else break;
        }
    }

    private routeMessage(type: number, data: Buffer): void {
        const MessageType = proto.videosdk.MessageType;
        try {
            switch (type) {
                case MessageType.MEETING_METHOD_RESPONSE:
                    this.handleMethodResponse(proto.videosdk.MeetingMethodResponse.decode(data));
                    break;
                case MessageType.PARTICIPANT_METHOD_RESPONSE:
                    this.handleMethodResponse(proto.videosdk.ParticipantMethodResponse.decode(data));
                    break;
                case MessageType.MEETING_EVENT:
                    this.handleEvent(proto.videosdk.MeetingEvent.decode(data));
                    break;
                case MessageType.PARTICIPANT_EVENT:
                    this.handleEvent(proto.videosdk.ParticipantEvent.decode(data));
                    break;
                case MessageType.VIDEO_FRAME:
                    this.handleVideoFrame(proto.videosdk.VideoFrame.decode(data));
                    break;
                case MessageType.AUDIO_FRAME:
                    this.handleAudioFrame(proto.videosdk.AudioFrame.decode(data));
                    break;
            }
        } catch (error: any) {
            this.emit('error', error);
        }
    }

    private handleVideoFrame(frame: proto.videosdk.IVideoFrame): void {
        if (frame.data && frame.data.length > 0) this.emit('video-frame', frame);
    }

    private handleAudioFrame(frame: proto.videosdk.IAudioFrame): void {
        if (frame.data && frame.data.length > 0) this.emit('audio-frame', frame);
    }

    private handleMethodResponse(response: any): void {
        const requestId = response.requestId;
        if (!requestId || !this.pending.has(requestId)) return;
        const { resolve, reject } = this.pending.get(requestId)!;
        this.pending.delete(requestId);
        response.success ? resolve(response) : reject(new Error(response.error));
    }

    private handleEvent(event: any): void {
        if (event.event) this.emit(event.event.replace(/_/g, '-'), event);
    }

    private handleDisconnect(): void {
        this.emit('disconnected');
        this.clearPendingRequests();
    }

    private clearPendingRequests(): void {
        for (const [, { reject }] of this.pending) reject(new Error('Disconnected'));
        this.pending.clear();
    }

    private sendControlMessage(data: Uint8Array, type: number): void {
        if (!this.controlSocket || this.controlSocket.destroyed) return;
        const header = Buffer.alloc(MESSAGE_LENGTH_BYTES + 1);
        header.writeUInt32BE(data.length + 1, 0);
        header.writeUInt8(type, MESSAGE_LENGTH_BYTES);
        this.controlSocket.write(header);
        this.controlSocket.write(Buffer.from(data));
    }

    private async callMethod(method: string, MessageClass: any, messageType: number, additionalData: Record<string, any> = {}): Promise<any> {
        return new Promise((resolve, reject) => {
            const requestId = `${++this.requestId}`;
            const message = MessageClass.create({ method, requestId, ...additionalData });
            const timeout = setTimeout(() => {
                this.pending.delete(requestId);
                reject(new Error(`Timeout: ${method}`));
            }, REQUEST_TIMEOUT);
            this.pending.set(requestId, {
                resolve: (response) => { clearTimeout(timeout); resolve(response); },
                reject: (error) => { clearTimeout(timeout); reject(error); }
            });
            this.sendControlMessage(MessageClass.encode(message).finish(), messageType);
        });
    }

    async join(config: JoinConfig): Promise<any> {
        return this.callMethod('join', proto.videosdk.MeetingMethod, proto.videosdk.MessageType.MEETING_METHOD, {
            join: proto.videosdk.JoinRequest.create({
                meetingId: config.meetingId, token: config.token, name: config.name,
                micEnabled: config.micEnabled ?? true, webcamEnabled: config.webcamEnabled ?? true
            })
        });
    }

    async leave(): Promise<any> {
        return this.callMethod('leave', proto.videosdk.MeetingMethod, proto.videosdk.MessageType.MEETING_METHOD);
    }

    async enableMic(): Promise<any> {
        return this.callMethod('enable_mic', proto.videosdk.MeetingMethod, proto.videosdk.MessageType.MEETING_METHOD);
    }

    async disableMic(): Promise<any> {
        return this.callMethod('disable_mic', proto.videosdk.MeetingMethod, proto.videosdk.MessageType.MEETING_METHOD);
    }

    async enableWebcam(): Promise<any> {
        return this.callMethod('enable_webcam', proto.videosdk.MeetingMethod, proto.videosdk.MessageType.MEETING_METHOD);
    }

    async disableWebcam(): Promise<any> {
        return this.callMethod('disable_webcam', proto.videosdk.MeetingMethod, proto.videosdk.MessageType.MEETING_METHOD);
    }

    sendVideoFrame(data: Uint8Array, width: number, height: number): void {
        if (!this.videoWorker) return;
        const frame = proto.videosdk.VideoFrame.create({ data, width, height, timestamp: Date.now() });
        try {
            this.videoWorker.postMessage({ type: 'video-frame', data: Buffer.from(proto.videosdk.VideoFrame.encode(frame).finish()) });
        } catch (error) { this.emit('error', error); }
    }

    sendAudioFrame(data: Uint8Array, sampleRate: number, channels: number): void {
        if (!this.audioWorker) return;
        const frame = proto.videosdk.AudioFrame.create({ data, sampleRate, channels });
        try {
            this.audioWorker.postMessage({ type: 'audio-frame', data: Buffer.from(proto.videosdk.AudioFrame.encode(frame).finish()) });
        } catch (error) { this.emit('error', error); }
    }

    private cleanupProcess(): void {
        if (this.audioWorker) { this.audioWorker.terminate(); this.audioWorker = null; }
        if (this.videoWorker) { this.videoWorker.terminate(); this.videoWorker = null; }
        if (this.pythonProcess) { this.pythonProcess.kill(); this.pythonProcess = null; }
    }

    disconnect(): void {
        this.clearPendingRequests();
        if (this.controlSocket) { this.controlSocket.end(); this.controlSocket = null; }
        this.cleanupProcess();
        try { if (fs.existsSync(this.socketPath)) fs.unlinkSync(this.socketPath); } catch (err) { }
    }

    private createHandshakeBuffer(sessionId: string, pipeType: number): Uint8Array {
        const sessionIdBytes = Buffer.from(sessionId, 'utf8');
        const payload = Buffer.alloc(2 + sessionIdBytes.length + 2);
        let offset = 0;
        payload.writeUInt8(0x0A, offset++);
        payload.writeUInt8(sessionIdBytes.length, offset++);
        sessionIdBytes.copy(payload, offset);
        offset += sessionIdBytes.length;
        payload.writeUInt8(0x10, offset++);
        payload.writeUInt8(pipeType, offset++);
        return payload.subarray(0, offset);
    }
}

export default VideoSDK;
module.exports = VideoSDK;
module.exports.default = VideoSDK;
