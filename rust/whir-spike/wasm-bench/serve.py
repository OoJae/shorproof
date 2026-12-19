# serve.py <directory> <port> [address, default 127.0.0.1] [results file]
# With a results file, JSON posted to /results is appended to it, one line each (phone.html reports its runs this way).
import functools, http.server, json, os, sys, threading
directory, port = sys.argv[1], int(sys.argv[2])
address = sys.argv[3] if len(sys.argv) > 3 else '127.0.0.1'
results = sys.argv[4] if len(sys.argv) > 4 else None
lock = threading.Lock()
class H(http.server.SimpleHTTPRequestHandler):
    timeout = 600  # phones can be slow to download the module
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.wasm': 'application/wasm', '.js': 'text/javascript'}
    def do_POST(self):
        try:
            size = int(self.headers.get('Content-Length') or 0)
            if not results or self.path != '/results' or not 0 < size <= 4096: raise ValueError
            line = json.dumps(json.loads(self.rfile.read(size)), separators=(',', ':'))
            with lock, open(results, 'a+') as f:
                if f.tell() > 1 << 20: raise ValueError
                f.write(line + '\n')
            self.send_response(204)
        except ValueError:
            self.send_response(400)
        self.end_headers()
    def end_headers(self):
        # phone.html reloads between proofs, so let the phone keep the scripts and the module, but check each time that they haven't changed.
        self.send_header('Cache-Control', 'no-cache' if results and self.path.endswith(('.js', '.wasm')) else 'no-store')
        # A proxy may compress the module and drop Content-Length, so state its real size for phone.html's progress and check.
        if self.path.endswith('.wasm') and os.path.isfile(self.translate_path(self.path)):
            self.send_header('X-File-Size', str(os.path.getsize(self.translate_path(self.path))))
        # Cross-origin isolation: the threaded build shares one WebAssembly memory (SharedArrayBuffer) across workers.
        self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
        self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
        super().end_headers()
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer((address, port), functools.partial(H, directory=directory)).serve_forever()
