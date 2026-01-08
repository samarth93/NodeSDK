import asyncio
import time
import fractions
from vsaiortc.mediastreams import MediaStreamTrack
from av.packet import Packet

SAMPLE_RATE = 48000
TIME_BASE = fractions.Fraction(1, SAMPLE_RATE)
SAMPLES_PER_FRAME = 960


class AudioTrack(MediaStreamTrack):
    kind = "audio"

    def __init__(self):
        super().__init__()
        self.queue = asyncio.Queue()
        self._start = None
        self._timestamp = 0
        self._push_count = 0
        self._recv_count = 0

    def push(self, data, channels=2):
        self._push_count += 1
        self.queue.put_nowait(bytes(data))

    async def recv(self):
        opus_bytes = await self.queue.get()
        self._recv_count += 1
        
        if self._recv_count % 100 == 0:
            print(f"[AudioTrack] recv() called {self._recv_count} times, queue size={self.queue.qsize()}, packet size={len(opus_bytes)}")
        
        if self._start is None:
            self._start = time.time()
            self._timestamp = 0
        else:
            self._timestamp += SAMPLES_PER_FRAME

        packet = Packet(opus_bytes)
        packet.pts = self._timestamp
        packet.dts = self._timestamp
        packet.time_base = TIME_BASE
        
        return packet


class VideoTrack(MediaStreamTrack):
    kind = "video"

    def __init__(self):
        super().__init__()
        self.queue = asyncio.Queue()
        self._start = time.time()

    def push(self, data, width, height):
        self.queue.put_nowait((data, width, height))

    async def recv(self):
        from av import VideoFrame
        
        data, width, height = await self.queue.get()
        
        pts = int((time.time() - self._start) * 90000)
        
        frame = VideoFrame(width=width, height=height, format='yuv420p')
        
        y_size = width * height
        uv_size = (width // 2) * (height // 2)
        
        frame.planes[0].update(data[0:y_size])
        frame.planes[1].update(data[y_size:y_size + uv_size])
        frame.planes[2].update(data[y_size + uv_size:])
        
        frame.pts = pts
        frame.time_base = fractions.Fraction(1, 90000)
        
        return frame
