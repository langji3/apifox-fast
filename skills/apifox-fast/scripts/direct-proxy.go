//go:build windows

package main

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	ipUnicastIf = 31 // Windows Winsock IP_UNICAST_IF
)

var (
	iphlpapi          = syscall.NewLazyDLL("iphlpapi.dll")
	procGetIpFwdTable = iphlpapi.NewProc("GetIpForwardTable")
)

type mibIpForwardRow struct {
	ForwardDest      uint32
	ForwardMask      uint32
	ForwardPolicy    uint32
	ForwardNextHop   uint32
	ForwardIfIndex   uint32
	ForwardType      uint32
	ForwardProto     uint32
	ForwardAge       uint32
	ForwardNextHopAS uint32
	ForwardMetric1   uint32
	ForwardMetric2   uint32
	ForwardMetric3   uint32
	ForwardMetric4   uint32
	ForwardMetric5   uint32
}

func htonl(v uint32) uint32 {
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], v)
	return *(*uint32)(unsafe.Pointer(&b[0]))
}

func ipFromUint32(v uint32) net.IP {
	return net.IPv4(byte(v), byte(v>>8), byte(v>>16), byte(v>>24))
}

func isVirtualIfaceName(name string) bool {
	low := strings.ToLower(name)
	for _, kw := range []string{
		"clash", "mihomo", "meta", "tun", "tap", "wintun", "sing-box", "singbox",
		"vethernet", "hyper-v", "vmware", "vmnet", "virtualbox", "vbox",
		"tailscale", "wireguard", "zerotier", "loopback", "v2ray", "nekoray",
		"openvpn", "nordlynx", "utun",
	} {
		if strings.Contains(low, kw) {
			return true
		}
	}
	return false
}

func isFakeIPGateway(ip net.IP) bool {
	ip4 := ip.To4()
	if ip4 == nil {
		return false
	}
	return ip4[0] == 198 && (ip4[1] == 18 || ip4[1] == 19)
}

func detectPhysicalIfIndex() (uint32, string, string, error) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return 0, "", "", err
	}
	ifaceByIdx := map[int]net.Interface{}
	for _, ifc := range ifaces {
		ifaceByIdx[ifc.Index] = ifc
	}

	var size uint32
	procGetIpFwdTable.Call(0, uintptr(unsafe.Pointer(&size)), 1)
	if size == 0 {
		return 0, "", "", fmt.Errorf("GetIpForwardTable returned size 0")
	}
	buf := make([]byte, size)
	ret, _, _ := procGetIpFwdTable.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)), 1)
	if ret != 0 {
		return 0, "", "", fmt.Errorf("GetIpForwardTable failed: %d", ret)
	}

	numEntries := *(*uint32)(unsafe.Pointer(&buf[0]))
	rowSize := unsafe.Sizeof(mibIpForwardRow{})

	bestIdx := uint32(0)
	bestMetric := uint32(0xFFFFFFFF)
	bestName := ""
	bestGw := ""

	for i := uint32(0); i < numEntries; i++ {
		offset := 4 + uintptr(i)*rowSize
		if offset+rowSize > uintptr(len(buf)) {
			break
		}
		row := (*mibIpForwardRow)(unsafe.Pointer(&buf[offset]))
		if row.ForwardDest != 0 || row.ForwardMask != 0 {
			continue
		}
		gw := ipFromUint32(row.ForwardNextHop)
		if isFakeIPGateway(gw) {
			continue
		}
		ifc, ok := ifaceByIdx[int(row.ForwardIfIndex)]
		if !ok {
			continue
		}
		if (ifc.Flags&net.FlagUp) == 0 || (ifc.Flags&net.FlagLoopback) != 0 {
			continue
		}
		if isVirtualIfaceName(ifc.Name) {
			continue
		}
		if row.ForwardMetric1 < bestMetric {
			bestMetric = row.ForwardMetric1
			bestIdx = row.ForwardIfIndex
			bestName = ifc.Name
			bestGw = gw.String()
		}
	}
	if bestIdx == 0 {
		return 0, "", "", fmt.Errorf("no physical default IPv4 route found")
	}
	return bestIdx, bestName, bestGw, nil
}

func makeBoundDialer(ifIndex uint32, timeout time.Duration) *net.Dialer {
	beIdx := int(htonl(ifIndex))
	return &net.Dialer{
		Timeout:   timeout,
		KeepAlive: 30 * time.Second,
		Control: func(network, address string, c syscall.RawConn) error {
			var sockErr error
			if err := c.Control(func(fd uintptr) {
				sockErr = syscall.SetsockoptInt(syscall.Handle(fd), syscall.IPPROTO_IP, ipUnicastIf, beIdx)
			}); err != nil {
				return err
			}
			return sockErr
		},
	}
}

type dnsCacheEntry struct {
	ips       []string
	expiresAt time.Time
}

type dohResolver struct {
	client *http.Client
	mu     sync.RWMutex
	cache  map[string]dnsCacheEntry
}

func newDohResolver(ifIndex uint32) *dohResolver {
	dialer := makeBoundDialer(ifIndex, 3*time.Second)
	tr := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			return dialer.DialContext(ctx, "tcp4", addr)
		},
		MaxIdleConns:        10,
		IdleConnTimeout:     60 * time.Second,
		TLSHandshakeTimeout: 3 * time.Second,
	}
	return &dohResolver{
		client: &http.Client{Transport: tr, Timeout: 4 * time.Second},
		cache:  make(map[string]dnsCacheEntry),
	}
}

type dohResponse struct {
	Status int `json:"Status"`
	Answer []struct {
		Type int    `json:"type"`
		TTL  int    `json:"TTL"`
		Data string `json:"data"`
	} `json:"Answer"`
}

func (r *dohResolver) resolveIPv4(ctx context.Context, host string) ([]string, error) {
	if ip := net.ParseIP(host); ip != nil {
		return []string{host}, nil
	}
	r.mu.RLock()
	if ent, ok := r.cache[host]; ok && time.Now().Before(ent.expiresAt) {
		r.mu.RUnlock()
		return ent.ips, nil
	}
	r.mu.RUnlock()

	endpoints := []string{
		"https://223.5.5.5/resolve?name=" + url.QueryEscape(host) + "&type=A",
		"https://223.6.6.6/resolve?name=" + url.QueryEscape(host) + "&type=A",
	}
	var lastErr error
	for _, ep := range endpoints {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, ep, nil)
		if err != nil {
			lastErr = err
			continue
		}
		req.Header.Set("Accept", "application/dns-json")
		resp, err := r.client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil || resp.StatusCode != 200 {
			lastErr = fmt.Errorf("doh %s status %d err %v", ep, resp.StatusCode, err)
			continue
		}
		var dr dohResponse
		if err := json.Unmarshal(body, &dr); err != nil {
			lastErr = err
			continue
		}
		var ips []string
		minTTL := 300
		for _, a := range dr.Answer {
			if a.Type == 1 && net.ParseIP(a.Data) != nil {
				ips = append(ips, a.Data)
				if a.TTL > 0 && a.TTL < minTTL {
					minTTL = a.TTL
				}
			}
		}
		if len(ips) > 0 {
			if minTTL < 30 {
				minTTL = 30
			}
			r.mu.Lock()
			r.cache[host] = dnsCacheEntry{ips: ips, expiresAt: time.Now().Add(time.Duration(minTTL) * time.Second)}
			r.mu.Unlock()
			return ips, nil
		}
		lastErr = fmt.Errorf("doh %s returned no A records", ep)
	}
	return nil, lastErr
}

func dialDirect(ctx context.Context, resolver *dohResolver, dialer *net.Dialer, host, port string) (net.Conn, string, error) {
	ips, err := resolver.resolveIPv4(ctx, host)
	if err != nil {
		return nil, "", err
	}
	var lastErr error
	for _, ip := range ips {
		conn, err := dialer.DialContext(ctx, "tcp4", net.JoinHostPort(ip, port))
		if err == nil {
			return conn, ip, nil
		}
		lastErr = err
	}
	return nil, "", lastErr
}

func loopbackListenAddr(addr string) (string, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "", err
	}
	if strings.EqualFold(host, "localhost") {
		host = "127.0.0.1"
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return "", fmt.Errorf("listen address must be on loopback")
	}
	return net.JoinHostPort(ip.String(), port), nil
}

func matchesConnectTarget(authority, targetHost, targetPort string) bool {
	host, port, err := net.SplitHostPort(authority)
	if err != nil {
		// A missing port denotes the standard HTTPS port.
		return targetPort == "443" && strings.EqualFold(authority, targetHost)
	}
	return strings.EqualFold(host, targetHost) && port == targetPort
}

func main() {
	listenAddr := flag.String("listen", "127.0.0.1:0", "local listen address")
	targetURLStr := flag.String("target", "https://api.apifox.com", "upstream reverse-proxy target URL")
	ifIndexFlag := flag.Uint("ifindex", 0, "override physical interface index")
	probeHost := flag.String("probe", "", "probe host:port via physical NIC and exit")
	watchStdin := flag.Bool("watch-stdin", false, "exit automatically when stdin closes")
	verbose := flag.Bool("verbose", false, "log connection diagnostics to stderr (never logs headers/bodies)")
	flag.Parse()
	bindAddr, err := loopbackListenAddr(*listenAddr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "ERR listen: %v\n", err)
		os.Exit(1)
	}
	targetURL, err := url.Parse(*targetURLStr)
	if err != nil || targetURL.Scheme != "https" || targetURL.Hostname() == "" || targetURL.User != nil {
		fmt.Fprintln(os.Stderr, "ERR target must be an HTTPS URL with a host and without user information")
		os.Exit(1)
	}
	targetHost, targetPort := targetURL.Hostname(), targetURL.Port()
	if targetPort == "" {
		targetPort = "443"
	}

	ifIndex := uint32(*ifIndexFlag)
	ifName, gw := "override", ""
	if ifIndex == 0 {
		var err error
		ifIndex, ifName, gw, err = detectPhysicalIfIndex()
		if err != nil {
			fmt.Fprintf(os.Stderr, "ERR detect physical interface: %v\n", err)
			os.Exit(1)
		}
	}

	resolver := newDohResolver(ifIndex)
	dialer := makeBoundDialer(ifIndex, 4*time.Second)

	if *probeHost != "" {
		host, port, err := net.SplitHostPort(*probeHost)
		if err != nil {
			host = *probeHost
			port = "443"
		}
		t0 := time.Now()
		ips, err := resolver.resolveIPv4(context.Background(), host)
		tDns := time.Since(t0)
		if err != nil {
			fmt.Fprintf(os.Stderr, "PROBE DNS FAIL (%v): %v\n", tDns, err)
			os.Exit(2)
		}
		t1 := time.Now()
		conn, ip, err := dialDirect(context.Background(), resolver, dialer, host, port)
		tDial := time.Since(t1)
		if err != nil {
			fmt.Fprintf(os.Stderr, "PROBE DIAL FAIL (%v): %v\n", tDial, err)
			os.Exit(3)
		}
		local := conn.LocalAddr().String()
		remote := conn.RemoteAddr().String()
		conn.Close()
		out, _ := json.Marshal(map[string]any{
			"ok":          true,
			"ifIndex":     ifIndex,
			"ifName":      ifName,
			"gateway":     gw,
			"host":        host,
			"resolvedIPs": ips,
			"selectedIP":  ip,
			"localAddr":   local,
			"remoteAddr":  remote,
			"dnsMs":       tDns.Milliseconds(),
			"tcpMs":       tDial.Milliseconds(),
		})
		fmt.Println(string(out))
		return
	}

	resolvedIPs, dnsErr := resolver.resolveIPv4(context.Background(), targetHost)
	if dnsErr != nil && *verbose {
		fmt.Fprintf(os.Stderr, "[WARN] pre-warm DNS failed: %v\n", dnsErr)
	}

	directTransport := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			h, p, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			conn, ip, err := dialDirect(ctx, resolver, dialer, h, p)
			if *verbose {
				if err != nil {
					fmt.Fprintf(os.Stderr, "[DIAL FAIL] %s -> %v\n", addr, err)
				} else {
					fmt.Fprintf(os.Stderr, "[DIAL OK] %s -> %s:%s (local=%s)\n", addr, ip, p, conn.LocalAddr())
				}
			}
			return conn, err
		},
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
		},
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          64,
		MaxIdleConnsPerHost:   32,
		IdleConnTimeout:       120 * time.Second,
		TLSHandshakeTimeout:   5 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}

	revProxy := httputil.NewSingleHostReverseProxy(targetURL)
	revProxy.Transport = directTransport
	origDirector := revProxy.Director
	revProxy.Director = func(req *http.Request) {
		origDirector(req)
		req.Host = targetURL.Host
	}
	revProxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		if *verbose {
			fmt.Fprintf(os.Stderr, "[PROXY ERR] %s %s: %v\n", r.Method, r.URL.Path, err)
		}
		http.Error(w, err.Error(), http.StatusBadGateway)
	}

	ln, err := net.Listen("tcp", bindAddr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "ERR listen: %v\n", err)
		os.Exit(1)
	}

	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodConnect {
				if !matchesConnectTarget(r.Host, targetHost, targetPort) {
					http.Error(w, "CONNECT target is not the configured upstream", http.StatusForbidden)
					return
				}
				upstream, _, err := dialDirect(r.Context(), resolver, dialer, targetHost, targetPort)
				if err != nil {
					http.Error(w, err.Error(), http.StatusBadGateway)
					return
				}
				hj, ok := w.(http.Hijacker)
				if !ok {
					upstream.Close()
					http.Error(w, "hijack unsupported", http.StatusInternalServerError)
					return
				}
				clientConn, bufRW, err := hj.Hijack()
				if err != nil {
					upstream.Close()
					return
				}
				_, _ = clientConn.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
				go func() {
					defer upstream.Close()
					defer clientConn.Close()
					if bufRW.Reader.Buffered() > 0 {
						_, _ = io.CopyN(upstream, bufRW.Reader, int64(bufRW.Reader.Buffered()))
					}
					_, _ = io.Copy(upstream, clientConn)
				}()
				go func() {
					defer upstream.Close()
					defer clientConn.Close()
					_, _ = io.Copy(clientConn, upstream)
				}()
				return
			}
			t0 := time.Now()
			revProxy.ServeHTTP(w, r)
			if *verbose {
				fmt.Fprintf(os.Stderr, "[REQ] %s %s (%dms)\n", r.Method, r.URL.Path, time.Since(t0).Milliseconds())
			}
		}),
	}

	// Clean exit on OS signal or parent stdin EOF
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-sigCh
		_ = srv.Close()
	}()
	if *watchStdin {
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			_ = srv.Close()
		}()
	}

	ready, _ := json.Marshal(map[string]any{
		"ready":       true,
		"apiBaseUrl":  "http://" + ln.Addr().String(),
		"target":      targetURL.String(),
		"resolvedIPs": resolvedIPs,
		"ifIndex":     ifIndex,
		"ifName":      ifName,
		"gateway":     gw,
	})
	fmt.Println(string(ready))

	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		fmt.Fprintf(os.Stderr, "ERR serve: %v\n", err)
		os.Exit(1)
	}
}
