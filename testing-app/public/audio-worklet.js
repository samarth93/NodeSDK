class AudioProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.bufferSize = 960;
        this.buffer = new Float32Array(this.bufferSize * 2);
        this.bufferIndex = 0;
    }

    process(inputs, outputs, parameters) {
        const input = inputs[0];
        if (!input || !input.length) return true;

        const left = input[0] || new Float32Array(128);
        const right = input[1] || input[0];

        for (let i = 0; i < left.length; i++) {
            this.buffer[this.bufferIndex * 2] = left[i];
            this.buffer[this.bufferIndex * 2 + 1] = right[i];
            this.bufferIndex++;

            if (this.bufferIndex >= this.bufferSize) {
                const int16Buffer = new Int16Array(this.bufferSize * 2);
                for (let j = 0; j < this.bufferSize * 2; j++) {
                    const s = Math.max(-1, Math.min(1, this.buffer[j]));
                    int16Buffer[j] = s < 0 ? s * 0x8000 : s * 0x7FFF;
                }

                this.port.postMessage({
                    type: 'audio',
                    buffer: int16Buffer.buffer
                }, [int16Buffer.buffer]);

                this.buffer = new Float32Array(this.bufferSize * 2);
                this.bufferIndex = 0;
            }
        }
        return true;
    }
}

registerProcessor('audio-processor', AudioProcessor);
