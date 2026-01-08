const socket = io({ transports: ['websocket'], upgrade: false });
const audioSocket = io({ path: '/audio-socket', transports: ['websocket'], upgrade: false });

// Log socket connection status
socket.on('connect', () => console.log('[Socket] Main socket connected'));
socket.on('disconnect', () => console.log('[Socket] Main socket disconnected'));
audioSocket.on('connect', () => console.log('[AudioSocket] Connected!'));
audioSocket.on('disconnect', () => console.log('[AudioSocket] Disconnected'));
audioSocket.on('connect_error', (err) => console.error('[AudioSocket] Connection error:', err));

let localStream;
let audioEncoder;
let audioDecoder;

async function initCamera() {
    try {
        localStream = await navigator.mediaDevices.getUserMedia({
            video: { width: 640, height: 480, frameRate: 30 },
            audio: { sampleRate: 48000, channelCount: 2 }
        });
        document.getElementById('local-video').srcObject = localStream;

        await setupAudioEncoder();
        setupVideoCapture();
        setupAudioDecoder();

        console.log("Media initialized with Opus");
    } catch (err) {
        console.error('Error:', err);
    }
}

async function setupAudioEncoder() {
    console.log('[setupAudioEncoder] Starting audio encoder setup...');

    if (typeof AudioEncoder === 'undefined') {
        console.error('[setupAudioEncoder] WebCodecs AudioEncoder not supported in this browser');
        return;
    }
    console.log('[setupAudioEncoder] WebCodecs available');

    const audioTrack = localStream.getAudioTracks()[0];
    if (!audioTrack) {
        console.error('[setupAudioEncoder] No audio track found in localStream!');
        return;
    }

    const settings = audioTrack.getSettings();
    console.log('[setupAudioEncoder] Audio track settings:', settings);

    // Create AudioContext at the TARGET sample rate (48kHz for Opus)
    const targetSampleRate = 48000;
    const targetChannels = 2;
    const audioCtx = new AudioContext({ sampleRate: targetSampleRate });
    console.log('[setupAudioEncoder] AudioContext created at', audioCtx.sampleRate, 'Hz');

    // Create audio source from the microphone stream
    const source = audioCtx.createMediaStreamSource(localStream);

    // Create a ScriptProcessorNode to capture resampled audio
    // Buffer size of 960 samples = 20ms at 48kHz (standard Opus frame size)
    const bufferSize = 4096; // Larger buffer for stability
    const processor = audioCtx.createScriptProcessor(bufferSize, targetChannels, targetChannels);

    let frameCount = 0;
    audioEncoder = new AudioEncoder({
        output: (chunk) => {
            frameCount++;
            if (frameCount <= 5 || frameCount % 50 === 0) {
                console.log(`[Browser] Opus chunk #${frameCount}, size=${chunk.byteLength} bytes, audioSocket.connected=${audioSocket.connected}`);
            }
            if (!audioSocket.connected) {
                if (frameCount <= 5) console.warn('[Browser] AudioSocket not connected, dropping frame');
                return;
            }
            const buffer = new ArrayBuffer(chunk.byteLength);
            chunk.copyTo(buffer);
            audioSocket.emit('local-audio-frame', { bits: buffer, sampleRate: targetSampleRate, channels: targetChannels });
        },
        error: (e) => console.error('[setupAudioEncoder] Encoder error:', e)
    });
    console.log('[setupAudioEncoder] AudioEncoder created');

    const config = { codec: 'opus', sampleRate: targetSampleRate, numberOfChannels: targetChannels, bitrate: 64000 };
    const support = await AudioEncoder.isConfigSupported(config);
    console.log('[setupAudioEncoder] Opus encoder supported:', support.supported);

    if (!support.supported) {
        console.error('[setupAudioEncoder] Opus not supported');
        return;
    }

    audioEncoder.configure(config);
    console.log('[setupAudioEncoder] AudioEncoder configured, state:', audioEncoder.state);

    let sampleCount = 0;
    let processedFrames = 0;

    processor.onaudioprocess = (e) => {
        if (!audioEncoder || audioEncoder.state !== 'configured') return;

        processedFrames++;

        // Get audio data from input buffer (already at 48kHz due to AudioContext)
        const inputL = e.inputBuffer.getChannelData(0);
        const inputR = e.inputBuffer.numberOfChannels > 1 ? e.inputBuffer.getChannelData(1) : inputL;

        // Create interleaved Float32Array for AudioData
        const samples = inputL.length;
        const interleaved = new Float32Array(samples * 2);
        for (let i = 0; i < samples; i++) {
            interleaved[i * 2] = inputL[i];
            interleaved[i * 2 + 1] = inputR[i];
        }

        // Create AudioData and encode
        const timestamp = sampleCount * 1000000 / targetSampleRate; // microseconds
        sampleCount += samples;

        try {
            const audioData = new AudioData({
                format: 'f32-planar',
                sampleRate: targetSampleRate,
                numberOfFrames: samples,
                numberOfChannels: targetChannels,
                timestamp: timestamp,
                data: new Float32Array([...inputL, ...inputR]) // planar format: [L samples][R samples]
            });

            if (processedFrames <= 5 || processedFrames % 100 === 0) {
                console.log(`[setupAudioEncoder] Processing audio frame #${processedFrames}, samples=${samples}`);
            }

            audioEncoder.encode(audioData);
            audioData.close();
        } catch (err) {
            if (processedFrames <= 5) {
                console.error('[setupAudioEncoder] AudioData/encode error:', err);
            }
        }
    };

    // Connect the audio graph
    source.connect(processor);
    processor.connect(audioCtx.destination); // Required for ScriptProcessor to work

    console.log('[setupAudioEncoder] Audio processing pipeline started');
    console.log('[setupAudioEncoder] Setup complete');
}

function setupAudioDecoder() {
    let audioCtx;
    let nextTime = 0;
    let decodedFrameCount = 0;

    audioDecoder = new AudioDecoder({
        output: (frame) => {
            decodedFrameCount++;

            if (!audioCtx) {
                audioCtx = new AudioContext({ sampleRate: 48000 });
                console.log('[AudioDecoder] AudioContext created, state:', audioCtx.state);
                nextTime = audioCtx.currentTime;

                // Resume AudioContext if suspended (browser autoplay policy)
                if (audioCtx.state === 'suspended') {
                    console.log('[AudioDecoder] AudioContext suspended, attempting to resume...');
                    audioCtx.resume().then(() => {
                        console.log('[AudioDecoder] AudioContext resumed successfully');
                    }).catch(e => {
                        console.error('[AudioDecoder] Failed to resume AudioContext:', e);
                    });
                }
            }

            if (decodedFrameCount <= 5 || decodedFrameCount % 100 === 0) {
                console.log(`[AudioDecoder] Decoded frame #${decodedFrameCount}, channels=${frame.numberOfChannels}, samples=${frame.numberOfFrames}, audioCtx.state=${audioCtx.state}`);
            }

            const channels = frame.numberOfChannels;
            const samples = frame.numberOfFrames;
            const buffer = audioCtx.createBuffer(channels, samples, frame.sampleRate);

            for (let ch = 0; ch < channels; ch++) {
                const data = new Float32Array(samples);
                frame.copyTo(data, { planeIndex: ch });
                buffer.copyToChannel(data, ch);
            }

            const source = audioCtx.createBufferSource();
            source.buffer = buffer;
            source.connect(audioCtx.destination);

            if (nextTime < audioCtx.currentTime) nextTime = audioCtx.currentTime;
            source.start(nextTime);
            nextTime += buffer.duration;

            frame.close();
        },
        error: (e) => console.error('Decoder error:', e)
    });

    audioDecoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 });
    console.log('[AudioDecoder] Configured and ready');
}

function setupVideoCapture() {
    const videoTrack = localStream.getVideoTracks()[0];
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    canvas.width = 640;
    canvas.height = 480;

    const video = document.createElement('video');
    video.srcObject = new MediaStream([videoTrack]);
    video.play();

    const yuvBuffer = new Uint8Array(640 * 480 * 1.5);

    setInterval(() => {
        if (video.readyState >= 2) {
            ctx.drawImage(video, 0, 0, 640, 480);
            const rgba = ctx.getImageData(0, 0, 640, 480).data;
            rgbToYuv420p(rgba, 640, 480, yuvBuffer);
            socket.emit('local-video-frame', { data: yuvBuffer, width: 640, height: 480 });
        }
    }, 33);
}

function rgbToYuv420p(rgba, w, h, out) {
    let yi = 0, ui = w * h, vi = ui + (w >> 1) * (h >> 1);
    for (let row = 0; row < h; row++) {
        for (let col = 0; col < w; col++) {
            const i = (row * w + col) * 4;
            const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
            out[yi++] = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
            if (row % 2 === 0 && col % 2 === 0) {
                out[ui++] = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
                out[vi++] = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
            }
        }
    }
}

socket.on('meeting-joined', (d) => console.log('Joined:', d.meetingId));
socket.on('participant-joined', (d) => console.log('Participant joined:', d.displayName));

socket.on('participant-video-frame', (f) => {
    let canvas = document.getElementById(`video-${f.participantId}`);
    if (!canvas) {
        const wrapper = document.createElement('div');
        wrapper.className = 'video-card';
        wrapper.innerHTML = `<h4>${f.participantId}</h4>`;
        canvas = document.createElement('canvas');
        canvas.id = `video-${f.participantId}`;
        canvas.width = f.width;
        canvas.height = f.height;
        wrapper.appendChild(canvas);
        document.getElementById('video-grid').appendChild(wrapper);
    }
    const ctx = canvas.getContext('2d');
    ctx.putImageData(new ImageData(new Uint8ClampedArray(f.data), f.width, f.height), 0, 0);
});

socket.on('participant-left', (d) => {
    const el = document.getElementById(`video-${d.participantId}`);
    if (el) el.parentElement.remove();
});

let browserAudioCount = 0;
audioSocket.on('participant-audio-frame', (f) => {
    browserAudioCount++;
    if (browserAudioCount % 100 === 0) console.log('[Browser] Received audio frames:', browserAudioCount, 'from:', f.participantId);
    try {
        const chunk = new EncodedAudioChunk({ type: 'key', timestamp: 0, data: f.bits });
        audioDecoder.decode(chunk);
    } catch (e) {
        console.error('Audio decode error:', e);
    }
});

window.joinMeeting = () => {
    const token = document.getElementById('token').value;
    const meetingId = document.getElementById('meetingId').value;
    const name = document.getElementById('name').value;
    if (!token || !meetingId) { alert("Enter Token and Meeting ID"); return; }
    document.getElementById('join-form').classList.add('hidden');
    document.getElementById('controls').classList.remove('hidden');
    initCamera().then(() => {
        socket.emit('join-meeting', { token, meetingId, name, micEnabled: true, webcamEnabled: true });
    });
};

window.leaveMeeting = () => {
    socket.emit('leave-meeting');
    document.getElementById('join-form').classList.remove('hidden');
    document.getElementById('controls').classList.add('hidden');
    if (localStream) { localStream.getTracks().forEach(t => t.stop()); localStream = null; }
};

let micOn = true, camOn = true;
window.toggleMic = () => {
    micOn = !micOn;
    localStream?.getAudioTracks().forEach(t => t.enabled = micOn);
    socket.emit('toggle-mic', micOn);
    document.getElementById('btn-mic').textContent = micOn ? 'Mic: ON' : 'Mic: OFF';
};

window.toggleCam = () => {
    camOn = !camOn;
    localStream?.getVideoTracks().forEach(t => t.enabled = camOn);
    socket.emit('toggle-cam', camOn);
    document.getElementById('btn-cam').textContent = camOn ? 'Cam: ON' : 'Cam: OFF';
};

window.endMeeting = () => window.leaveMeeting();
window.toggleRec = () => alert("Not implemented");