process.stdin.once('data', data => {
  process.stdout.write(data);
  process.stderr.write('child stderr');
});
