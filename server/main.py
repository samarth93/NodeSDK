import asyncio
import os
import struct
import sys
import traceback

sys.path.insert(0, os.path.join(os.path.dirname(__file__), 'proto'))

from videosdk import VideoSDK
from meeting_handler import MeetingHandler
from frame_track import VideoTrack, AudioTrack

import meeting_methods_pb2
import meeting_events_pb2
import participant_events_pb2
import participant_methods_pb2
import stream_pb2
import protocol_pb2

SOCKET_PATH = os.getenv('VIDEOSDK_SOCKET_PATH', '/tmp/videosdk_electron/videosdk.sock')
MESSAGE_LENGTH_BYTES = 4

PIPE_CONTROL = 0
PIPE_AUDIO = 1
PIPE_VIDEO = 2

class Session:
    def __init__(self, session_id, control_reader, control_writer):
        self.session_id = session_id
        self.control_reader = control_reader
        self.control_writer = control_writer
        self.audio_reader = None
        self.audio_writer = None
        self.video_reader = None
        self.video_writer = None
        self.meeting = None
        self.handler = None
        self.video_track = None
        self.audio_track = None
        self.is_active = True

    async def send_message(self, data, msg_type):
        if not self.is_active or not self.control_writer:
            return
        try:
            length = struct.pack('>I', len(data) + 1)
            self.control_writer.write(length + bytes([msg_type]) + data)
            await self.control_writer.drain()
        except Exception as e:
            self.log(f"Send error: {e}")

    async def send_meeting_event(self, event, **kwargs):
        msg = meeting_events_pb2.MeetingEvent(event=event, **kwargs)
        await self.send_message(msg.SerializeToString(), protocol_pb2.MessageType.MEETING_EVENT)

    async def send_participant_event(self, event, **kwargs):
        msg = participant_events_pb2.ParticipantEvent(event=event, **kwargs)
        await self.send_message(msg.SerializeToString(), protocol_pb2.MessageType.PARTICIPANT_EVENT)

    async def handle_meeting_method(self, msg):
        response = meeting_methods_pb2.MeetingMethodResponse(request_id=msg.request_id, success=True)
        handlers = {
            'join': lambda: self.join_meeting(msg.join),
            'leave': lambda: self.meeting.leave() if self.meeting else None,
            'end': lambda: self.meeting.end() if self.meeting else None,
            'enable_mic': self.enable_mic,
            'disable_mic': lambda: self.meeting.disable_mic() if self.meeting else None,
            'enable_webcam': self.enable_webcam,
            'disable_webcam': lambda: self.meeting.disable_webcam() if self.meeting else None,
            'start_recording': lambda: self.meeting.start_recording() if self.meeting else None,
            'stop_recording': lambda: self.meeting.stop_recording() if self.meeting else None,
        }
        try:
            handler = handlers.get(msg.method)
            if handler:
                result = handler()
                if asyncio.iscoroutine(result):
                    await result
        except Exception as e:
            response.success = False
            response.error = str(e)
            self.log(f"Method failed [{msg.method}]: {e}")
        await self.send_message(response.SerializeToString(), protocol_pb2.MessageType.MEETING_METHOD_RESPONSE)

    async def enable_mic(self):
        if self.meeting:
            try:
                self.audio_track = AudioTrack()
                self.meeting.enable_mic(self.audio_track)
                self.log("Mic enabled")
            except Exception as e:
                self.log(f"enable_mic error: {e}")
                raise

    async def enable_webcam(self):
        if self.meeting:
            try:
                self.video_track = VideoTrack()
                self.meeting.enable_webcam(self.video_track)
                self.log("Webcam enabled")
            except Exception as e:
                self.log(f"enable_webcam error: {e}")
                raise

    async def handle_participant_method(self, msg):
        response = participant_methods_pb2.ParticipantMethodResponse(request_id=msg.request_id, success=True)
        try:
            participant = self.get_participant(msg.participant_id)
            if not participant:
                raise ValueError(f"Participant not found: {msg.participant_id}")
            handlers = {
                'enable_mic': participant.enable_mic,
                'disable_mic': participant.disable_mic,
                'enable_webcam': participant.enable_webcam,
                'disable_webcam': participant.disable_webcam,
                'remove': participant.remove,
                'set_quality': lambda: participant.set_quality(msg.quality)
            }
            handler = handlers.get(msg.method)
            if handler:
                handler()
        except Exception as e:
            response.success = False
            response.error = str(e)
            self.log(f"Participant method failed [{msg.method}]: {e}")
        await self.send_message(response.SerializeToString(), protocol_pb2.MessageType.PARTICIPANT_METHOD_RESPONSE)

    def get_participant(self, participant_id):
        if not self.meeting: return None
        if participant_id == self.meeting.local_participant.id: return self.meeting.local_participant
        return self.meeting.participants.get(participant_id)

    async def join_meeting(self, req):
        if req.webcam_enabled: self.video_track = VideoTrack()
        if req.mic_enabled: self.audio_track = AudioTrack()
        self.meeting = VideoSDK.init_meeting(
            meeting_id=req.meeting_id,
            name=req.name or f'Session-{self.session_id}',
            mic_enabled=req.mic_enabled,
            webcam_enabled=req.webcam_enabled,
            token=req.token,
            auto_consume=True,
            custom_video_track=self.video_track,
            custom_audio_track=self.audio_track
        )
        self.handler = MeetingHandler(self)
        self.meeting.add_event_listener(self.handler)
        self.log(f"Joining: {req.meeting_id}")
        self.meeting.join()

    def push_video_frame(self, frame):
        if self.video_track and self.is_active:
            self.video_track.push(frame.data, frame.width, frame.height)

    _outgoing_audio_count = 0
    
    def push_audio_frame(self, frame):
        if self.audio_track and self.is_active:
            Session._outgoing_audio_count += 1
            if Session._outgoing_audio_count % 100 == 0:
                self.log(f"[OUTGOING AUDIO] Pushed {Session._outgoing_audio_count} frames to AudioTrack, size={len(frame.data)} bytes")
            self.audio_track.push(frame.data, frame.channels)

    def log(self, msg):
        log_msg = f"[Session {self.session_id}] {msg}"
        print(log_msg)
        with open("/tmp/debug_python.log", "a") as f:
            f.write(log_msg + "\n")

    async def cleanup(self):
        self.is_active = False
        if self.meeting:
            try: self.meeting.leave()
            except Exception as e: self.log(f"Cleanup error: {e}")
            finally: self.meeting = None
        self.handler = None
        self.video_track = None
        self.audio_track = None

class MessageRouter:
    @staticmethod
    async def route(session, msg_type, data):
        routes = {
            protocol_pb2.MessageType.MEETING_METHOD: (meeting_methods_pb2.MeetingMethod, session.handle_meeting_method),
            protocol_pb2.MessageType.PARTICIPANT_METHOD: (participant_methods_pb2.ParticipantMethod, session.handle_participant_method),
            protocol_pb2.MessageType.VIDEO_FRAME: (stream_pb2.VideoFrame, session.push_video_frame),
            protocol_pb2.MessageType.AUDIO_FRAME: (stream_pb2.AudioFrame, session.push_audio_frame)
        }
        route = routes.get(msg_type)
        if not route: return
        proto_class, handler = route
        try:
            msg = proto_class()
            msg.ParseFromString(data)
            result = handler(msg)
            if asyncio.iscoroutine(result): await result
        except Exception as e:
            session.log(f"Routing error [{msg_type}]: {e}")

class Server:
    def __init__(self):
        self.sessions = {}

    async def start(self):
        self.setup_socket()
        server = await asyncio.start_unix_server(self.handle_connection, path=SOCKET_PATH)
        print(f"Server listening on {SOCKET_PATH}")
        async with server: await server.serve_forever()

    def setup_socket(self):
        directory = os.path.dirname(SOCKET_PATH)
        os.makedirs(directory, exist_ok=True)
        if os.path.exists(SOCKET_PATH): os.remove(SOCKET_PATH)

    async def handle_connection(self, reader, writer):
        try:
            length_data = await asyncio.wait_for(reader.readexactly(MESSAGE_LENGTH_BYTES), timeout=10.0)
            msg_length = struct.unpack('>I', length_data)[0]
            msg_type_data = await reader.readexactly(1)
            msg_type = ord(msg_type_data)
            msg_data = await reader.readexactly(msg_length - 1)
            if msg_type != protocol_pb2.MessageType.PIPE_HANDSHAKE:
                writer.close()
                return
            handshake = protocol_pb2.PipeHandshake()
            handshake.ParseFromString(msg_data)
            if handshake.pipe_type == PIPE_CONTROL:
                await self.create_new_session(handshake.session_id, reader, writer)
            else:
                await self.attach_media_pipe(handshake, reader, writer)
        except Exception:
            writer.close()

    async def create_new_session(self, session_id, reader, writer):
        session = Session(session_id, reader, writer)
        self.sessions[session_id] = session
        session.log("Control pipe connected")
        try:
            await self.process_control_messages(session)
        except Exception:
            pass
        finally:
            await self.cleanup_session(session_id)

    async def attach_media_pipe(self, handshake, reader, writer):
        session_id = handshake.session_id
        pipe_type = handshake.pipe_type
        session = self.sessions.get(session_id)
        if not session:
            writer.close()
            return
        if pipe_type == PIPE_AUDIO:
            session.audio_reader, session.audio_writer = reader, writer
            session.log("Audio pipe attached")
            await self.process_audio_pipe(session)
        elif pipe_type == PIPE_VIDEO:
            session.video_reader, session.video_writer = reader, writer
            session.log("Video pipe attached")
            await self.process_video_pipe(session)
        else:
            writer.close()

    async def process_control_messages(self, session):
        while session.is_active:
            try:
                length_data = await session.control_reader.readexactly(MESSAGE_LENGTH_BYTES)
                msg_length = struct.unpack('>I', length_data)[0]
                msg_type_data = await session.control_reader.readexactly(1)
                msg_type = ord(msg_type_data)
                msg_data = await session.control_reader.readexactly(msg_length - 1)
                await MessageRouter.route(session, msg_type, msg_data)
            except Exception: break

    async def process_audio_pipe(self, session):
        frame_count = 0
        session.log("Audio pipe processing started - waiting for frames...")
        while session.is_active and session.audio_reader:
            try:
                length_data = await session.audio_reader.readexactly(MESSAGE_LENGTH_BYTES)
                msg_length = struct.unpack('>I', length_data)[0]
                msg_type_data = await session.audio_reader.readexactly(1)
                msg_type = ord(msg_type_data)
                msg_data = await session.audio_reader.readexactly(msg_length - 1)
                if msg_type == protocol_pb2.MessageType.AUDIO_FRAME:
                    frame_count += 1
                    if frame_count <= 5 or frame_count % 100 == 0:
                        session.log(f"[AUDIO PIPE] Received frame #{frame_count}, size={len(msg_data)} bytes")
                    frame = stream_pb2.AudioFrame()
                    frame.ParseFromString(msg_data)
                    session.push_audio_frame(frame)
                else:
                    session.log(f"[AUDIO PIPE] Unexpected message type: {msg_type}")
            except Exception as e:
                session.log(f"[AUDIO PIPE] Error: {e}")
                break
        session.log("Audio pipe processing ended")

    async def process_video_pipe(self, session):
        while session.is_active and session.video_reader:
            try:
                length_data = await session.video_reader.readexactly(MESSAGE_LENGTH_BYTES)
                msg_length = struct.unpack('>I', length_data)[0]
                msg_type_data = await session.video_reader.readexactly(1)
                msg_type = ord(msg_type_data)
                msg_data = await session.video_reader.readexactly(msg_length - 1)
                if msg_type == protocol_pb2.MessageType.VIDEO_FRAME:
                    frame = stream_pb2.VideoFrame()
                    frame.ParseFromString(msg_data)
                    session.push_video_frame(frame)
            except Exception: break

    async def cleanup_session(self, session_id):
        if session_id in self.sessions:
            session = self.sessions[session_id]
            await session.cleanup()
            del self.sessions[session_id]

def main():
    server = Server()
    try: asyncio.run(server.start())
    except KeyboardInterrupt: pass

if __name__ == '__main__':
    main()
