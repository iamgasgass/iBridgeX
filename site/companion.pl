#!/usr/bin/perl
# iBridgeX's Companion for macOS: the page, on this Mac only, and the three
# things a browser can't do for it:
#
#   /api/usbmux   a connection to usbmuxd, macOS's service for iPhones on a cable
#   /api/fetch    a request to Apple or GitHub, made by macOS's curl
#   /api/store    the folder pairing files and the sign-in are kept in
#
# It has no part in what is said over them: that is all in the page's engine.js.
# Only Perl's own modules. It listens on 127.0.0.1 and answers only who has the
# key of this start, which only the page it opens is given.

use strict;
use warnings;
use Digest::SHA qw(sha1_base64 sha256_hex);
use Errno qw(EAGAIN EWOULDBLOCK EINTR);
use Fcntl qw(:flock O_RDONLY O_WRONLY O_CREAT O_EXCL O_RDWR F_SETFD F_DUPFD);
use File::Path qw(make_path);
use IO::Handle;
use IO::Select;
use IO::Socket::INET;
use IO::Socket::UNIX;
use POSIX ();

my $VERSION = '@VERSION@';
my @FILES = qw(@FILES@);    # name:sha256
my $APPLE_ROOTS = <<'PEM';
@APPLE_ROOTS@
PEM

my $SITE = $ENV{IBRIDGEX_SITE} || 'https://iamgasgass.github.io/iBridgeX';
my $HOME = $ENV{IBRIDGEX_HOME} || "$ENV{HOME}/Library/Application Support/iBridgeX";
my $DATA = "$HOME/data";
my $MUX = $ENV{USBMUXD_SOCKET_ADDRESS} || '/var/run/usbmuxd';
$MUX =~ s/^UNIX://;
my $CURL = -x '/usr/bin/curl' ? '/usr/bin/curl' : 'curl';
my $MAC = $^O eq 'darwin';
my $LIMIT = 64 << 20;       # the longest body of a request
my %TYPES = (html => 'text/html; charset=utf-8', js => 'text/javascript; charset=utf-8', css => 'text/css; charset=utf-8',
  svg => 'image/svg+xml', png => 'image/png', webmanifest => 'application/manifest+json', txt => 'text/plain; charset=utf-8');
my $POLICY = join '; ', "default-src 'none'", "script-src 'self'", "worker-src 'self'", "style-src 'self'", "img-src 'self' data: blob:",
  "connect-src 'self' ws://127.0.0.1:* wss:", "manifest-src 'self'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'none'";

$| = 1;
umask 077;
binmode STDOUT, ':utf8';
use utf8;
my $IT = ($ENV{LC_ALL} || $ENV{LC_MESSAGES} || $ENV{LANG} || '') =~ /^it/i;
$IT = 1 if $MAC && !$IT && (qx(/usr/bin/defaults read -g AppleLanguages 2>/dev/null) || '') =~ /^\(\s*"?it\b/;
sub say_ { my ($en, $it) = @_; print '  ', ($IT ? $it : $en), "\n" }
sub fail { print "\n"; say_(@_); print "\n"; exit 1 }

make_path($DATA, { mode => 0700 });
chmod 0700, $HOME, $DATA;

# One Companion at a time: a second start shows the page of the first.
sysopen(my $lock, "$HOME/running", O_RDWR | O_CREAT, 0600) or fail("Can't write in $HOME: $!", "Non posso scrivere in $HOME: $!");
if (!flock $lock, LOCK_EX | LOCK_NB) {
  my $url = <$lock> // '';
  chomp $url;
  print "\n";
  say_('iBridgeX is running already: here is its page.', "iBridgeX è già in esecuzione: ecco la sua pagina.");
  print "\n";
  show($url) if $url =~ m{^http://127\.0\.0\.1:\d+/#[0-9a-f]+$};
  exit 0;
}

print "\n  iBridgeX Companion $VERSION\n\n";
my %page = load();

my $server;
for my $port (47800 .. 47819) {
  $server = IO::Socket::INET->new(LocalAddr => '127.0.0.1', LocalPort => $port, Proto => 'tcp', Listen => 64, ReuseAddr => 1) and last;
}
fail("No free port: $!", "Nessuna porta libera: $!") unless $server;
my $HOST = '127.0.0.1:' . $server->sockport;
my $KEY = unpack 'H*', random_(24);
my $URL = "http://$HOST/#$KEY";
truncate $lock, 0;
seek $lock, 0, 0;
print $lock "$URL\n";
$lock->flush;

say_('Running. Leave this window open, and work in the page:', 'In funzione. Lascia aperta questa finestra e lavora nella pagina:');
print "\n    $URL\n\n";
say_('Ctrl-C, or “Quit” in the page, stops it.', 'Ctrl-C, oppure “Esci” nella pagina, lo ferma.');
print "\n";
show($URL);

my $parent = $$;
sub stop { truncate $lock, 0; print "\n"; say_('Stopped.', 'Fermato.'); $SIG{TERM} = 'IGNORE'; kill 'TERM', -$$ if getpgrp == $$; exit 0 }
$SIG{INT} = $SIG{TERM} = $SIG{HUP} = \&stop;
$SIG{CHLD} = sub { 1 while waitpid(-1, POSIX::WNOHANG()) > 0 };
$SIG{PIPE} = 'IGNORE';

while (1) {
  my $client = $server->accept or next;
  my $pid = fork;
  if (!defined $pid) { close $client; next }
  if ($pid) { close $client; next }
  $SIG{INT} = $SIG{TERM} = $SIG{HUP} = $SIG{CHLD} = 'DEFAULT';
  close $server;
  close $lock;
  binmode $client;
  eval { serve($client); 1 } or do { my $why = $@; $why =~ s/ at \S+ line \d+.*//s; reply($client, 500, 'text/plain; charset=utf-8', $why) };
  POSIX::_exit(0);
}

# --- the page -----------------------------------------------------------------

# Every file of the site, each the one this Companion was published with.
sub load {
  my %all;
  for (@FILES) {
    my ($name, $sum) = /^(.+):([0-9a-f]{64})$/ or next;
    my $kept = "$HOME/site/$name";
    my $data = slurp($kept);
    if (!defined $data || sha256_hex($data) ne $sum) {
      open my $in, '-|', $CURL, '-fsSL', '--retry', '2', "$SITE/$name?$sum" or fail("curl: $!", "curl: $!");
      binmode $in;
      $data = do { local $/; <$in> } // '';
      close $in;
      if (sha256_hex($data) ne $sum) {
        fail("Couldn't download the page ($name). Check the connection; if iBridgeX was updated just now, try again in a few minutes.",
          "Non riesco a scaricare la pagina ($name). Controlla la connessione; se iBridgeX è appena stato aggiornato, riprova tra qualche minuto.");
      }
      (my $dir = $kept) =~ s{/[^/]+$}{};
      make_path($dir, { mode => 0700 });
      spew($kept, $data);
    }
    $all{"/$name"} = $data;
  }
  $all{'/'} = $all{'/index.html'};
  return %all;
}

sub show {
  my ($url) = @_;
  return if $ENV{IBRIDGEX_NO_OPEN};
  system $MAC ? '/usr/bin/open' : 'xdg-open', $url;
}

# --- HTTP -----------------------------------------------------------------------

sub serve {
  my ($c) = @_;
  my $raw = '';
  local $SIG{ALRM} = sub { POSIX::_exit(0) };
  alarm 30;
  while ($raw !~ /\r\n\r\n/) {
    my $n = sysread $c, $raw, 65536, length $raw;
    return if !$n || length $raw > 1 << 20;
  }
  alarm 0;
  my ($head, $body) = split /\r\n\r\n/, $raw, 2;
  my ($first, @lines) = split /\r\n/, $head;
  my ($method, $target) = $first =~ m{^([A-Z]+) (/\S*) HTTP/1\.[01]$} or return reply($c, 400);
  my %h;
  for (@lines) { my ($k, $v) = /^([^:\s]+):\s*(.*?)\s*$/ or return reply($c, 400); $h{lc $k} = $v }

  # Another name for this address is another site's page trying to pass for ours.
  return reply($c, 403) if ($h{host} // '') ne $HOST || (defined $h{origin} && $h{origin} ne "http://$HOST");
  my ($path, $query) = split /\?/, $target, 2;
  if ($path !~ m{^/api/}) {
    return reply($c, 405) if $method ne 'GET' && $method ne 'HEAD';
    return reply($c, 404) unless exists $page{$path};
    my ($ext) = ($path eq '/' ? 'index.html' : $path) =~ /\.(\w+)$/;
    return reply($c, 200, $TYPES{$ext // ''} || 'application/octet-stream', $method eq 'HEAD' ? '' : $page{$path});
  }
  my $given = $path eq '/api/usbmux' ? $query : $h{'x-key'};
  return reply($c, 403) unless same($given // '', $KEY);

  return usbmux($c, \%h, $body) if $path eq '/api/usbmux';
  my $length = $h{'content-length'} // 0;
  return reply($c, 411) if exists $h{'transfer-encoding'} || $length !~ /^\d+$/;
  return reply($c, 413) if $length > $LIMIT;
  alarm 300;
  while (length $body < $length) { sysread($c, $body, 1 << 20, length $body) or return }
  alarm 0;
  return fetch_($c, $body) if $path eq '/api/fetch' && $method eq 'POST';
  return store($c, $method, $1, $body) if $path =~ m{^/api/store(?:/(.+))?$};
  if ($path eq '/api/hello') {
    my $os = $MAC ? qx(/usr/bin/sw_vers -productVersion) : '';
    chomp $os;
    return reply($c, 200, 'application/json', json({ version => $VERSION, macos => $os, usbmuxd => (-S $MUX ? 1 : 0) }));
  }
  if ($path eq '/api/quit' && $method eq 'POST') { reply($c, 200, 'text/plain', ''); kill 'INT', $parent; return }
  return reply($c, 404);
}

sub reply {
  my ($c, $status, $type, $body) = @_;
  my %said = (200 => 'OK', 400 => 'Bad Request', 403 => 'Forbidden', 404 => 'Not Found', 405 => 'Method Not Allowed', 411 => 'Length Required',
    413 => 'Content Too Large', 500 => 'Internal Server Error');
  $body //= '';
  utf8::encode($body) if utf8::is_utf8($body);
  put($c, "HTTP/1.1 $status $said{$status}\r\n" . headers_($type || 'text/plain; charset=utf-8') . 'Content-Length: ' . length($body) . "\r\n\r\n" . $body);
  shutdown $c, 1;
}
sub headers_ {
  return "Content-Type: $_[0]\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n"
    . "Cross-Origin-Opener-Policy: same-origin\r\nCross-Origin-Resource-Policy: same-origin\r\nContent-Security-Policy: $POLICY\r\nConnection: close\r\n";
}
sub put {
  my ($to, $data) = @_;
  for (my $at = 0; $at < length $data;) {
    my $n = syswrite $to, $data, 1 << 18, $at;
    if (!defined $n) { next if $! == EINTR; return 0 }
    $at += $n;
  }
  return 1;
}

# --- usbmuxd ----------------------------------------------------------------------

# The page's WebSocket (RFC 6455) and usbmuxd's socket, bytes passed both ways as they are.
sub usbmux {
  my ($c, $h, $in) = @_;
  my $accept = $h->{'sec-websocket-key'} or return reply($c, 400);
  return reply($c, 400) if lc($h->{upgrade} // '') ne 'websocket' || !defined $h->{origin};
  my $mux = IO::Socket::UNIX->new(Peer => $MUX) or return reply($c, 500, undef, "usbmuxd: $!");
  put($c, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "
      . sha1_base64($accept . '258EAFA5-E914-47DA-95CA-C5AB0DC85B11') . "=\r\n\r\n") or return;
  $_->blocking(0) for $c, $mux;
  my ($to_mux, $to_page, $ending) = ('', '', 0);
  my $most = 4 << 20;
  while (1) {
    # Whole frames of the page's, unmasked.
    while (!$ending && length $in >= 2) {
      my ($b0, $b1) = unpack 'CC', $in;
      my ($len, $at) = ($b1 & 0x7f, 2);
      if ($len == 126) { last if length $in < 4; $len = unpack 'x2 n', $in; $at = 4 }
      elsif ($len == 127) { last if length $in < 10; $len = unpack 'x2 Q>', $in; $at = 10 }
      return if !($b1 & 0x80) || $len > $LIMIT;
      last if length $in < $at + 4 + $len;
      my $mask = substr $in, $at, 4;
      my $data = substr $in, $at + 4, $len;
      substr($in, 0, $at + 4 + $len) = '';
      $data ^= substr $mask x (($len >> 2) + 1), 0, $len;
      my $op = $b0 & 15;
      if ($op == 0 || $op == 2) { $to_mux .= $data }
      elsif ($op == 8) { $to_page .= "\x88\x00"; $ending = 1 }
      elsif ($op == 9) { $to_page .= pack('CC', 0x8A, length $data) . $data }
    }
    return if $ending && $to_page eq '' && $to_mux eq '';

    my $read = IO::Select->new;
    $read->add($c) if !$ending && length $to_mux < $most;
    $read->add($mux) if !$ending && length $to_page < $most;
    my $write = IO::Select->new;
    $write->add($c) if $to_page ne '';
    $write->add($mux) if $to_mux ne '';
    my ($r, $w) = IO::Select->select($read, $write, undef, $ending ? 2 : undef);
    return if $ending && !$r && !$w;
    for my $s (@{ $w || [] }) {
      my $out = $s == $c ? \$to_page : \$to_mux;
      my $n = syswrite $s, $$out, 1 << 18;
      if (defined $n) { substr($$out, 0, $n) = '' } elsif ($! != EAGAIN && $! != EWOULDBLOCK && $! != EINTR) { return }
    }
    for my $s (@{ $r || [] }) {
      my $n = $s == $c ? sysread($c, $in, 1 << 18, length $in) : sysread($mux, my $data, 1 << 18);
      if (!defined $n) { next if $! == EAGAIN || $! == EWOULDBLOCK || $! == EINTR; return }
      if ($s == $c) { return if !$n; next }
      if (!$n) { $to_page .= "\x88\x00"; $ending = 1; $to_mux = ''; next }
      $to_page .= ($n < 126 ? pack('CC', 0x82, $n) : $n < 65536 ? pack('CCn', 0x82, 126, $n) : pack('CCQ>', 0x82, 127, $n)) . $data;
    }
  }
}

# --- curl ---------------------------------------------------------------------------

# The request is a line of JSON ({method, url, headers, body}), then its body;
# the answer a line of JSON ({status, headers} or {error}), then its body as it comes.
sub fetch_ {
  my ($c, $raw) = @_;
  my ($line, $body) = split /\n/, $raw, 2;
  my $ask = parse($line);
  my ($method, $url) = @$ask{qw(method url)};
  return reply($c, 400) if $method !~ /^(GET|HEAD|POST|PUT|PATCH|DELETE)\z/ || $url !~ m{^https?://([^/?#:\s]+)(:\d+)?(?:[/?]\S*)?\z};
  my $host = lc $1;
  my @config = ("url = " . quoted($url), 'globoff', 'silent', 'show-error', 'http1.1', 'include', 'suppress-connect-headers',
    'proto = "=http,https"', 'connect-timeout = 20', 'no-buffer', 'header = "Expect:"');
  push @config, $method eq 'HEAD' ? 'head' : "request = \"$method\"";
  for (@{ $ask->{headers} || [] }) {
    my ($k, $v) = @$_;
    return reply($c, 400) if $k !~ /^[A-Za-z0-9-]+\z/ || $v =~ /[\r\n\0]/;
    # A header without a value is written with a semicolon.
    push @config, 'header = ' . quoted($v eq '' ? "$k;" : "$k: $v");
  }
  push @config, 'data-binary = "@/dev/fd/3"' if $ask->{body};
  if ($host =~ /(^|\.)apple\.com$/) { my $roots = apple_roots(); push @config, 'cacert = ' . quoted($roots) if $roots }

  pipe my $config_r, my $config_w;
  pipe my $body_r, my $body_w;
  pipe my $out_r, my $out_w;
  pipe my $err_r, my $err_w;
  my $pid = fork // die "fork: $!";
  if (!$pid) {
    # Moved out of the way first, so none is overwritten before it is copied.
    my @from = map { fcntl $_, F_DUPFD, 20 } $config_r, $out_w, $err_w, $body_r;
    POSIX::dup2($from[$_], $_) for 0 .. 3;
    POSIX::close($_) for 4 .. 40;
    exec $CURL, '-q', '-K', '-' or POSIX::_exit(127);
  }
  close $_ for $config_r, $body_r, $out_w, $err_w;
  binmode $_ for $config_w, $body_w, $out_r, $err_r;
  put($config_w, join("\n", @config) . "\n");
  close $config_w;
  put($body_w, $body) if $ask->{body};
  close $body_w;

  my ($got, $started, $error) = ('', 0, '');
  my $watch = IO::Select->new($c, $out_r, $err_r);
  while ($watch->exists($out_r) || $watch->exists($err_r)) {
    for my $s ($watch->can_read) {
      if ($s == $c) {
        # The page gave up: so does curl.
        my $n = sysread $c, my $junk, 4096;
        if (!$n) { kill 'KILL', $pid; waitpid $pid, 0; return }
        next;
      }
      my $n = sysread $s, my $data, 1 << 18;
      if (!$n) { $watch->remove($s); next }
      if ($s == $err_r) { $error .= $data; next }
      if ($started) { chunk($c, $data) or do { kill 'KILL', $pid; return }; next }
      $got .= $data;
      while (!$started && $got =~ /\r?\n\r?\n/) {
        my ($head, $rest) = ($`, $');
        my ($status, @lines) = split /\r?\n/, $head;
        ($status) = $status =~ m{^HTTP/\S+ (\d+)};
        $status //= 0;
        $got = $rest;
        next if $status >= 100 && $status < 200;
        my @headers = map { /^([^:]+):\s*(.*?)\s*$/ ? [$1, $2] : () } @lines;
        put($c, "HTTP/1.1 200 OK\r\n" . headers_('application/octet-stream') . "Transfer-Encoding: chunked\r\n\r\n");
        chunk($c, json({ status => $status + 0, headers => \@headers }) . "\n");
        $started = 1;
        chunk($c, $got) if length $got;
      }
    }
  }
  waitpid $pid, 0;
  my $code = $? >> 8;
  if (!$started) {
    $error =~ s/^curl: \(\d+\)\s*//;
    $error =~ s/\s+$//;
    return reply($c, 200, 'application/octet-stream', json({ error => $error || "curl ended with $code" }) . "\n");
  }
  # Without its last chunk the page knows the answer broke off.
  put($c, "0\r\n\r\n") if !$?;
}
sub chunk { my ($c, $data) = @_; return put($c, sprintf("%x\r\n", length $data) . $data . "\r\n") }
sub quoted { my ($s) = @_; $s =~ s/([\\"])/\\$1/g; return "\"$s\"" }

# Apple's sign-in shows certificates of Apple's own root, which public lists leave out.
sub apple_roots {
  my $path = "$HOME/roots.pem";
  my ($public) = grep { -r } grep { defined } $ENV{CURL_CA_BUNDLE}, '/etc/ssl/cert.pem', '/etc/ssl/certs/ca-certificates.crt';
  my $all = (defined $public ? slurp($public) : '') . "\n" . $APPLE_ROOTS;
  my $have = slurp($path);
  spew($path, $all) if !defined $have || $have ne $all;
  return $path;
}

# --- the folder -----------------------------------------------------------------------

sub store {
  my ($c, $method, $name, $body) = @_;
  if (!defined $name) {
    my @found;
    my @dirs = ('');
    while (defined(my $dir = shift @dirs)) {
      opendir my $d, "$DATA/$dir" or next;
      for (sort readdir $d) {
        next if /^\./;
        my $p = $dir eq '' ? $_ : "$dir/$_";
        if (-d "$DATA/$p") { push @dirs, $p } elsif (-f _) { push @found, $p }
      }
    }
    return reply($c, 200, 'application/json', json(\@found));
  }
  $name =~ s/%([0-9A-Fa-f]{2})/chr hex $1/ge;
  return reply($c, 400) if $name !~ m{^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:/[A-Za-z0-9_-][A-Za-z0-9._-]*){0,4}\z};
  my $path = "$DATA/$name";
  if ($method eq 'GET') {
    my $data = slurp($path);
    return defined $data ? reply($c, 200, 'application/octet-stream', $data) : reply($c, 404);
  }
  if ($method eq 'PUT') {
    (my $dir = $path) =~ s{/[^/]+$}{};
    make_path($dir, { mode => 0700 });
    spew($path, $body);
    return reply($c, 200);
  }
  if ($method eq 'DELETE') { unlink $path; return reply($c, 200) }
  return reply($c, 405);
}

sub slurp {
  my ($path) = @_;
  open my $f, '<:raw', $path or return undef;
  local $/;
  return scalar(<$f>) // '';
}
# Whole or not at all, and only this user's to read.
sub spew {
  my ($path, $data) = @_;
  my $new = "$path.$$.new";
  unlink $new;
  sysopen(my $f, $new, O_WRONLY | O_CREAT | O_EXCL, 0600) or die "$path: $!\n";
  binmode $f;
  put($f, $data) && close($f) && rename($new, $path) or do { my $why = $!; unlink $new; die "$path: $why\n" };
}

# --- odds and ends --------------------------------------------------------------------

sub random_ {
  my ($n) = @_;
  open my $f, '<:raw', '/dev/urandom' or die "urandom: $!";
  sysread($f, my $data, $n) == $n or die 'urandom';
  return $data;
}
sub same {
  my ($a, $b) = @_;
  return 0 if length $a != length $b;
  my $d = 0;
  $d |= ord(substr $a, $_, 1) ^ ord(substr $b, $_, 1) for 0 .. length($a) - 1;
  return $d == 0;
}

# As much JSON as is said here; bytes above ASCII are passed as they are.
sub json {
  my ($v) = @_;
  return '[' . join(',', map { json($_) } @$v) . ']' if ref $v eq 'ARRAY';
  return '{' . join(',', map { json("$_") . ':' . json($v->{$_}) } sort keys %$v) . '}' if ref $v eq 'HASH';
  return $v if $v =~ /^(?:0|[1-9]\d{0,14})$/;
  $v =~ s/([\\"])/\\$1/g;
  $v =~ s/([\x00-\x1f])/sprintf '\\u%04x', ord $1/ge;
  return "\"$v\"";
}
sub parse {
  my ($text) = @_;
  my $value;
  my %plain = ('"' => '"', '\\' => '\\', '/' => '/', b => "\b", f => "\f", n => "\n", r => "\r", t => "\t");
  $value = sub {
    $text =~ /\G\s*/gc;
    if ($text =~ /\G"((?:[^"\\]|\\.)*)"/gc) {
      my $s = $1;
      $s =~ s{\\(?:u([0-9a-fA-F]{4})|(.))}{defined $1 ? do { my $ch = chr hex $1; utf8::encode($ch); $ch } : $plain{$2} // die "JSON\n"}ge;
      return $s;
    }
    return $1 + 0 if $text =~ /\G(-?\d+)/gc;
    return $1 eq 'true' ? 1 : 0 if $text =~ /\G(true|false|null)/gc;
    if ($text =~ /\G\[/gc) {
      my @list;
      return \@list if $text =~ /\G\s*\]/gc;
      while (1) { push @list, $value->(); next if $text =~ /\G\s*,/gc; return \@list if $text =~ /\G\s*\]/gc; die "JSON\n" }
    }
    if ($text =~ /\G\{/gc) {
      my %all;
      return \%all if $text =~ /\G\s*\}/gc;
      while (1) {
        my $k = $value->();
        $text =~ /\G\s*:/gc or die "JSON\n";
        $all{$k} = $value->();
        next if $text =~ /\G\s*,/gc;
        return \%all if $text =~ /\G\s*\}/gc;
        die "JSON\n";
      }
    }
    die "JSON\n";
  };
  return $value->();
}
