// WhatsApp drops the connection when the "browser version" it is given looks
// wrong, which shows up as an endless QR code loop. Evolution API builds that
// value from the kernel name, and under WSL2 that is something like
// "6.6.87-microsoft-standard-WSL2". Report an ordinary Ubuntu instead.
//
// Loaded with NODE_OPTIONS=--require, so it runs before the app reads `os`.
// os.platform() is left alone: ffmpeg uses it to find its program.
const os = require('os');

const RELEASE = '20.0.04';
const hostname = os.hostname().split('.')[0].replace(/[^a-zA-Z0-9-]/g, '') || 'desktop';

os.release = () => RELEASE;
os.type = () => 'Linux';
os.version = () => 'Ubuntu 20.04 LTS';
os.hostname = () => hostname;

process.stderr.write(`[wsl2-patch] applied: os.release()='${RELEASE}'\n`);
