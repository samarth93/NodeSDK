from videosdk import MeetingEventHandler, ParticipantEventHandler
import asyncio
import fractions
import stream_pb2
import protocol_pb2

SAMPLE_RATE = 48000
TIME_BASE = fractions.Fraction(1, SAMPLE_RATE)


class MeetingHandler(MeetingEventHandler):
    def __init__(self, session):
        super().__init__()
        self.session = session
        self.participant_handlers = {}

    def on_meeting_joined(self, data):
        asyncio.create_task(self.handle_meeting_joined())

    async def handle_meeting_joined(self):
        try:
            await self.session.send_meeting_event(
                'meeting_joined',
                meeting_id=self.session.meeting.id,
                participant_id=self.session.meeting.local_participant.id
            )
            participant = self.session.meeting.local_participant
            handler = ParticipantHandler(participant, self.session)
            participant.add_event_listener(handler)
            self.participant_handlers[participant.id] = handler
        except Exception as e:
            self.session.log(f"Meeting joined error: {e}")

    def on_meeting_left(self, data):
        asyncio.create_task(self.handle_meeting_left())

    async def handle_meeting_left(self):
        try:
            await self.session.send_meeting_event('meeting_left')
        except Exception as e:
            self.session.log(f"Meeting left error: {e}")

    def on_participant_joined(self, participant):
        asyncio.create_task(self.handle_participant_joined(participant))

    async def handle_participant_joined(self, participant):
        try:
            handler = ParticipantHandler(participant, self.session)
            participant.add_event_listener(handler)
            self.participant_handlers[participant.id] = handler
            await self.session.send_participant_event(
                'participant_joined',
                participant_id=participant.id,
                display_name=participant.display_name,
                is_local=False
            )
        except Exception as e:
            self.session.log(f"Participant joined error: {e}")

    def on_participant_left(self, participant):
        asyncio.create_task(self.handle_participant_left(participant))

    async def handle_participant_left(self, participant):
        try:
            if participant.id in self.participant_handlers:
                del self.participant_handlers[participant.id]
            await self.session.send_participant_event(
                'participant_left',
                participant_id=participant.id
            )
        except Exception as e:
            self.session.log(f"Participant left error: {e}")

    def on_recording_state_changed(self, data):
        asyncio.create_task(self.handle_recording_state_changed(data))

    async def handle_recording_state_changed(self, data):
        try:
            await self.session.send_meeting_event(
                'recording_state_changed',
                status=data.get('status', '')
            )
        except Exception as e:
            self.session.log(f"Recording state error: {e}")

    def on_error(self, data):
        asyncio.create_task(self.handle_error(data))

    async def handle_error(self, data):
        try:
            await self.session.send_meeting_event('error', message=str(data))
        except Exception as e:
            self.session.log(f"Error handler failed: {e}")


class ParticipantHandler(ParticipantEventHandler):
    def __init__(self, participant, session):
        super().__init__()
        self.participant = participant
        self.session = session
        self.stream_tasks = {}

    def on_stream_enabled(self, stream):
        print(f"[DEBUG] on_stream_enabled called: participant={self.participant.id}, stream.kind={stream.kind}")
        asyncio.create_task(self.handle_stream_enabled(stream))

    async def handle_stream_enabled(self, stream):
        try:
            # Check if this is the local participant - don't process local streams
            # Local participant streams are outgoing (browser -> session)
            # Remote participant streams are incoming (session -> browser)
            is_local = self.participant.id == self.session.meeting.local_participant.id
            
            await self.session.send_participant_event(
                'stream_enabled',
                participant_id=self.participant.id,
                kind=stream.kind
            )
            
            # Only process streams from remote participants
            if is_local:
                self.session.log(f"Skipping local participant stream: {stream.kind}")
                return
            
            self.session.log(f"Processing REMOTE participant stream: {self.participant.id} - {stream.kind}")
            
            if stream.kind == 'video':
                task = asyncio.create_task(self.stream_video(stream))
                self.stream_tasks['video'] = task
            elif stream.kind == 'audio':
                task = asyncio.create_task(self.stream_audio(stream))
                self.stream_tasks['audio'] = task
                
        except Exception as e:
            self.session.log(f"Stream enabled error: {e}")

    def on_stream_disabled(self, stream):
        asyncio.create_task(self.handle_stream_disabled(stream))

    async def handle_stream_disabled(self, stream):
        try:
            await self.session.send_participant_event(
                'stream_disabled',
                participant_id=self.participant.id,
                kind=stream.kind
            )
            
            if stream.kind in self.stream_tasks:
                self.stream_tasks[stream.kind].cancel()
                del self.stream_tasks[stream.kind]
                
        except Exception as e:
            self.session.log(f"Stream disabled error: {e}")

    async def stream_video(self, stream):
        try:
            while True:
                frame = await stream.track.recv()
                img = frame.to_ndarray(format='rgba')
                
                video_frame = stream_pb2.VideoFrame(
                    data=img.tobytes(),
                    width=frame.width,
                    height=frame.height,
                    timestamp=int(frame.time * 1000) if frame.time else 0,
                    participant_id=self.participant.id
                )
                
                await self.session.send_message(
                    video_frame.SerializeToString(),
                    protocol_pb2.MessageType.VIDEO_FRAME
                )
                
        except asyncio.CancelledError:
            pass
        except Exception as e:
            self.session.log(f"Video stream error [{self.participant.id}]: {e}")

    async def stream_audio(self, stream):
        try:
            import av
            
            # Create Opus encoder with proper channel layout configuration
            # PyAV newer versions require channel layout to be set via 'layout' property
            encoder = av.CodecContext.create("libopus", "w")
            encoder.sample_rate = SAMPLE_RATE
            encoder.format = "s16"
            encoder.bit_rate = 64000
            encoder.time_base = TIME_BASE
            
            # Set channel layout properly for PyAV compatibility
            try:
                # Try newer PyAV API first (uses ChannelLayout object)
                encoder.layout = av.AudioLayout("stereo")
            except (AttributeError, TypeError):
                try:
                    # Fallback for older PyAV versions
                    encoder.layout = "stereo"
                except Exception:
                    pass
            
            # Open the encoder (this finalizes the configuration)
            encoder.open()
            
            resampler = av.AudioResampler(format="s16", layout="stereo", rate=SAMPLE_RATE, frame_size=960)
            
            self.session.log(f"Audio encoder initialized for participant {self.participant.id}")

            frame_count = 0
            sent_count = 0
            while True:
                frame = await stream.track.recv()
                frame_count += 1
                
                if frame_count % 100 == 0:
                    self.session.log(f"[AUDIO DEBUG] Received {frame_count} frames from {self.participant.id}, sent {sent_count} packets")
                
                for resampled in resampler.resample(frame):
                    for packet in encoder.encode(resampled):
                        sent_count += 1
                        audio_frame = stream_pb2.AudioFrame(
                            data=bytes(packet),
                            sample_rate=SAMPLE_RATE,
                            channels=2,
                            participant_id=self.participant.id
                        )
                        
                        await self.session.send_message(
                            audio_frame.SerializeToString(),
                            protocol_pb2.MessageType.AUDIO_FRAME
                        )
        except asyncio.CancelledError:
            pass
        except Exception as e:
            self.session.log(f"Audio stream error [{self.participant.id}]: {e}")
            import traceback
            self.session.log(traceback.format_exc())
