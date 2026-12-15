import {state} from "./state.js";import {parseSerialLine} from "./parser.js";import {elements,notice,connection,render,processPacket} from "./ui.js";
export async function connect(){const el=elements();notice("");if(!("serial"in navigator)){notice("Web Serial is unavailable here. Use Chrome or Edge on desktop.");return}try{state.port=await navigator.serial.requestPort();await state.port.open({baudRate:115200});if(!state.port.readable)throw Error("Selected device has no readable stream.");state.reader=state.port.readable.getReader();connection("serial","Serial connected");el.connect.disabled=true;el.disconnect.disabled=false;readLoop()}catch(error){state.port=null;if(error.name!=="NotFoundError")notice(`Could not connect: ${error.message||"permission denied"}`)}}
async function readLoop(){const decoder=new TextDecoder();state.keepReading=true;state.buffer="";try{while(state.keepReading&&state.reader){const{value,done}=await state.reader.read();if(done)break;state.buffer+=decoder.decode(value,{stream:true});const lines=state.buffer.split(/\r?\n/);state.buffer=lines.pop()||"";lines.forEach(processLine)}}catch(error){if(state.keepReading)notice(`Serial read error: ${error.message||"device stopped responding"}`)}finally{if(state.reader){try{state.reader.releaseLock()}catch(error){}state.reader=null}}}
function processLine(line){const record=parseSerialLine(line);if(!record){if(String(line).trim()){state.malformedCount++;render()}return}processPacket(record,false)}
export async function disconnect(){state.keepReading=false;if(state.reader)try{await state.reader.cancel()}catch(error){}if(state.port)try{await state.port.close()}catch(error){notice(`Could not close serial device: ${error.message}`)}state.reader=null;state.port=null;const el=elements();el.connect.disabled=false;el.disconnect.disabled=true;connection("disconnected","Disconnected")}

let ws = null;

export async function connectWebSocket(ip) {
  const el = elements();
  notice("");

  if (!ip) {
    notice("Enter the ESP32 IP address first.");
    return;
  }

  try {
    ws = new WebSocket(`ws://${ip}:81/`);

    ws.onopen = () => {
      connection("websocket", "WebSocket connected");
      el.connect.disabled = true;
      el.disconnect.disabled = false;
    };

    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        const record = {
          trial: Number(data.trial),
          message: String(data.message || "FCW_WARN").toUpperCase(),
          decision: String(data.decision || "IDLE").toUpperCase(),
          distance: Number(data.distance),
          latency: Number(data.latency),
          imu: data.imu === null || data.imu === undefined ? null : Number(data.imu),
          rawLine: String(data.rawLine || ""),
          receivedAt: new Date()
        };
        processPacket(record, false);
      } catch (e) {
        state.malformedCount++;
        render();
      }
    };

    ws.onerror = () => notice("WebSocket error - check the ESP32 IP and that both devices are on the same Wi-Fi.");

    ws.onclose = () => {
      if (ws) {
        connection("disconnected", "Disconnected");
        el.connect.disabled = false;
        el.disconnect.disabled = true;
      }
      ws = null;
    };
  } catch (error) {
    notice(`Could not connect: ${error.message}`);
  }
}

export async function disconnectWebSocket() {
  if (ws) {
    ws.close();
    ws = null;
  }
  connection("disconnected", "Disconnected");
  const el = elements();
  el.connect.disabled = false;
  el.disconnect.disabled = true;
}
