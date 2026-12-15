import socket

ESP32_IP = "192.168.1.112"
ESP32_PORT = 4210
MESSAGE = b"FCW_WARN"

sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sock.settimeout(3)

sock.sendto(MESSAGE, (ESP32_IP, ESP32_PORT))
print(f"Sent {MESSAGE.decode()} to {ESP32_IP}:{ESP32_PORT}")

try:
    data, addr = sock.recvfrom(1024)
    print(f"Reply from {addr}: {data.decode()}")
except socket.timeout:
    print("No reply received.")

sock.close()