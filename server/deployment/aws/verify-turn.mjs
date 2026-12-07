import assert from 'node:assert/strict';
import { randomBytes, createHash, createHmac } from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';

function attr(type, bytes) {
  const out=Buffer.alloc(4+Math.ceil(bytes.length/4)*4);
  out.writeUInt16BE(type);out.writeUInt16BE(bytes.length,2);bytes.copy(out,4);return out;
}
function request(type,attributes,key) {
  const payload=Buffer.concat(attributes),header=Buffer.alloc(20);
  header.writeUInt16BE(type);header.writeUInt16BE(payload.length+(key?24:0),2);
  header.writeUInt32BE(0x2112a442,4);randomBytes(12).copy(header,8);
  const bytes=Buffer.concat([header,payload]);
  return key?Buffer.concat([bytes,attr(8,createHmac('sha1',key).update(bytes).digest())]):bytes;
}
function parse(bytes) {
  const attrs=new Map();
  for(let i=20;i<bytes.length;) {
    const type=bytes.readUInt16BE(i),size=bytes.readUInt16BE(i+2);
    attrs.set(type,bytes.subarray(i+4,i+4+size));i+=4+Math.ceil(size/4)*4;
  }
  return {type:bytes.readUInt16BE(0),attrs};
}
async function allocate(host,transport,credentials,expectedIP) {
  const udp=transport==='udp';
  const socket=udp?dgram.createSocket('udp4'):transport==='tls'?tls.connect({host,port:5349,servername:host}):net.connect({host,port:3478});
  socket.on('error',()=>{});
  if(!udp)socket.setTimeout(10000,()=>socket.destroy(new Error(`TURN ${transport} connection timeout`)));
  if(!udp) await once(socket,transport==='tls'?'secureConnect':'connect');
  async function exchange(bytes) {
    return new Promise((resolve,reject)=>{
      let buffer=Buffer.alloc(0);
      const timer=setTimeout(()=>{cleanup();reject(new Error(`TURN ${transport} timeout`));},10000);
      const event=udp?'message':'data';
      const cleanup=()=>{clearTimeout(timer);socket.off(event,onData);socket.off('error',onError);};
      function onError(e){cleanup();reject(e);}
      function onData(data){
        buffer=Buffer.concat([buffer,data]);
        if(buffer.length<20 || buffer.length<20+buffer.readUInt16BE(2))return;
        cleanup();resolve(parse(buffer.subarray(0,20+buffer.readUInt16BE(2))));
      }
      socket.on(event,onData);socket.once('error',onError);
      if(udp)socket.send(bytes,3478,host);else socket.write(bytes);
    });
  }
  try {
    const requested=attr(0x19,Buffer.from([17,0,0,0]));
    const challenge=await exchange(request(3,[requested]));
    assert.equal(challenge.type,0x113);
    const realm=challenge.attrs.get(0x14),nonce=challenge.attrs.get(0x15);
    assert.ok(realm && nonce);
    const key=createHash('md5').update(`${credentials.username}:${realm.toString()}:${credentials.credential}`).digest();
    const auth=[attr(6,Buffer.from(credentials.username)),attr(0x14,realm),attr(0x15,nonce)];
    const allocated=await exchange(request(3,[requested,...auth],key));
    assert.equal(allocated.type,0x103,`TURN ${transport} allocation rejected`);
    const address=allocated.attrs.get(0x16);assert.equal(address?.[1],1);
    const ip=Array.from(address.subarray(4,8),(n,i)=>n^Buffer.from([0x21,0x12,0xa4,0x42])[i]).join('.');
    assert.equal(ip,expectedIP,'TURN must advertise the public EIP, not the EC2 private IP');
    const port=address.readUInt16BE(2)^0x2112;assert.ok(port>=49160 && port<=49260);
    const removed=await exchange(request(4,[attr(0x0d,Buffer.alloc(4)),...auth],key));
    assert.equal(removed.type,0x104);
    console.log(`PASS: TURN ${transport} authenticated allocation, public address, configured port range, cleanup`);
  }finally{if(udp)socket.close();else socket.destroy();}
}
export async function verifyTurn(host,credentials,expectedIP) {
  for(const transport of ['udp','tcp','tls'])await allocate(host,transport,credentials,expectedIP);
}
