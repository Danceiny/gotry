// Preloaded into a service that says `listening on …` on stderr: it gets a SIGTERM the moment it writes that line, so
// whether it can already stop in order does not depend on how fast somebody else reads the line. If it cannot, the
// signal ends it on the spot.
const write = process.stderr.write
process.stderr.write = function (chunk, ...rest) {
  const written = write.call(this, chunk, ...rest)
  if (String(chunk).includes('listening on')) process.kill(process.pid, 'SIGTERM')
  return written
}
