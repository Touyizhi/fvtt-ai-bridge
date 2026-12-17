"""Windows Graphics Capture worker; JSON lines over private parent pipes, never a desktop capture."""
import base64, ctypes, json, os, sys, threading, time
from ctypes import wintypes as w
import cv2
import numpy as np
from windows_capture import WindowsCapture

u = ctypes.windll.user32
k = ctypes.windll.kernel32
u.GetWindowThreadProcessId.argtypes = [w.HWND, ctypes.POINTER(w.DWORD)]
u.IsWindow.argtypes = u.IsIconic.argtypes = u.IsWindowVisible.argtypes = [w.HWND]
u.GetWindowTextW.argtypes = [w.HWND, w.LPWSTR, ctypes.c_int]
k.OpenProcess.argtypes = [w.DWORD, w.BOOL, w.DWORD]
k.OpenProcess.restype = w.HANDLE
k.QueryFullProcessImageNameW.argtypes = [w.HANDLE, w.DWORD, w.LPWSTR, ctypes.POINTER(w.DWORD)]
k.CloseHandle.argtypes = [w.HANDLE]
lock = threading.Lock()
def emit(value):
    with lock:
        print(json.dumps(value, ensure_ascii=True), flush=True)

def windows(marker):
    result = []
    @ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    def callback(hwnd, _):
        if not u.IsWindowVisible(hwnd): return True
        title = ctypes.create_unicode_buffer(4096)
        u.GetWindowTextW(hwnd, title, 4096)
        if marker not in title.value: return True
        pid = w.DWORD()
        u.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        process = k.OpenProcess(0x1000, False, pid.value)
        if process:
            path, size = ctypes.create_unicode_buffer(4096), w.DWORD(4096)
            ok = k.QueryFullProcessImageNameW(process, 0, path, ctypes.byref(size))
            k.CloseHandle(process)
            if ok and os.path.basename(path.value).lower() == 'foundry virtual tabletop.exe':
                result.append({'hwnd': hwnd, 'pid': pid.value, 'title': title.value.replace(marker, '').strip()})
        return True
    u.EnumWindows(callback, 0)
    return result

def run(marker):
    matches = []
    for _ in range(20):
        matches = windows(marker)
        if matches: break
        time.sleep(.1)
    if len(matches) != 1: raise RuntimeError('Cannot uniquely identify the marked Foundry desktop window')
    target = matches[0]
    hwnd = target['hwnd']
    capture = WindowsCapture(window_hwnd=hwnd, cursor_capture=False, draw_border=None, minimum_update_interval=None)
    state = {'received': 0., 'pending': None, 'baseline': None, 'sample': 0., 'published': 0., 'count': 0, 'minimized': False}
    ended = threading.Event()
    @capture.event
    def on_frame_arrived(frame, control):
        # Release the native mapped surface when callback returns; retain a bounded CPU copy.
        now = time.monotonic()
        if now - state['received'] >= .25:
            state['received'] = now
            state['pending'] = frame.frame_buffer[:, :, :3].copy()
        if ended.is_set(): control.stop()
    def process_frame(frame):
        try:
            now = time.monotonic()
            if now - state['sample'] < .25 or u.IsIconic(hwnd): return
            state['sample'] = now
            pixels = frame
            small = cv2.resize(pixels, (320, 180), interpolation=cv2.INTER_AREA)
            baseline = state['baseline']
            ratio = 1. if baseline is None else float(np.mean(np.max(cv2.absdiff(small, baseline), axis=2) >= 24))
            if baseline is not None and ratio < .003: return
            if now - state['published'] < .75: return
            height, width = pixels.shape[:2]
            scale = min(1., 1600 / width, 1000 / height)
            resized = cv2.resize(pixels, (max(1, round(width * scale)), max(1, round(height * scale))), interpolation=cv2.INTER_AREA)
            for quality in (80, 60, 40):
                ok, encoded = cv2.imencode('.jpg', resized, [cv2.IMWRITE_JPEG_QUALITY, quality])
                if ok and encoded.size <= 510000: break
            if not ok or encoded.size > 510000: raise RuntimeError('Captured JPEG exceeds frame budget')
            state['count'] += 1
            state['baseline'] = small.copy()
            state['published'] = now
            emit({'type': 'frame', 'sequence': state['count'], 'capturedAt': time.time(), 'sourceWidth': width, 'sourceHeight': height,
                  'width': resized.shape[1], 'height': resized.shape[0], 'changeRatio': ratio,
                  'image': {'mimeType': 'image/jpeg', 'data': base64.b64encode(encoded).decode('ascii')}})
        except Exception as error:
            emit({'type': 'error', 'error': str(error)}); ended.set()
    @capture.event
    def on_closed():
        ended.set(); emit({'type': 'closed'})
    control = capture.start_free_threaded()
    emit({'type': 'started', 'window': target})
    def commands():
        for line in sys.stdin:
            if line.strip() == 'stop': break
        ended.set()
    threading.Thread(target=commands, daemon=True).start()
    try:
        while not ended.wait(.25):
            if not u.IsWindow(hwnd) or control.is_finished(): break
            pending = state['pending']
            if pending is not None: process_frame(pending)
            minimized = bool(u.IsIconic(hwnd))
            if minimized != state['minimized']:
                state['minimized'] = minimized
                if not minimized: state['baseline'] = None
                emit({'type': 'paused' if minimized else 'resumed'})
    finally:
        ended.set(); control.stop()

if __name__ == '__main__':
    try: run(sys.argv[1])
    except Exception as error:
        emit({'type': 'error', 'error': str(error)}); sys.exit(1)

