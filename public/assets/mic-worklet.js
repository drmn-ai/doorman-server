/* Doorman.ai: sends microphone audio to the page in 100 ms chunks of 16-bit PCM. */
class DoormanAiMic extends AudioWorkletProcessor {
	constructor() {
		super();
		this.size = Math.round( sampleRate / 10 );
		this.buffer = new Int16Array( this.size );
		this.filled = 0;
	}
	process( inputs ) {
		const channel = inputs[ 0 ] && inputs[ 0 ][ 0 ];
		if ( channel ) {
			for ( let i = 0; i < channel.length; i++ ) {
				const sample = Math.max( -1, Math.min( 1, channel[ i ] ) );
				this.buffer[ this.filled++ ] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
				if ( this.filled === this.size ) {
					this.port.postMessage( this.buffer.buffer.slice( 0 ) );
					this.filled = 0;
				}
			}
		}
		return true;
	}
}
registerProcessor( 'doorman-ai-mic', DoormanAiMic );
