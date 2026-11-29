package onda

import (
	"fmt"
	"io"
	"net/http"
	"strings"
)

func (a *App) registerPublicRoutes(register func(string, http.HandlerFunc)) {
	register("GET /health", a.handleHealth)
	register("GET /api/v1/assets", a.handleAssets)
	register("GET /api/v1/assets/{symbol}", a.handleAsset)
}

func publicCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.EscapedPath()
		symbol, detail := strings.CutPrefix(path, "/api/v1/assets/")
		if path != "/health" && path != "/api/v1/assets" && !(detail && !strings.Contains(symbol, "/")) {
			next.ServeHTTP(w, r)
			return
		}

		h := w.Header()
		h.Add("Vary", "Origin")
		h.Set("Access-Control-Allow-Credentials", "true")
		origin := r.Header.Get("Origin")
		if origin != "" {
			h.Set("Access-Control-Allow-Origin", origin)
		}
		if r.Method != http.MethodOptions {
			next.ServeHTTP(w, r)
			return
		}
		if origin == "" || r.Header.Get("Access-Control-Request-Method") == "" {
			h.Set("Content-Type", "text/plain")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, "Invalid Preflight Request")
			return
		}
		h.Set("Vary", "Origin, Access-Control-Request-Headers")
		h.Set("Access-Control-Allow-Methods", "GET,HEAD,POST")
		if requested, ok := r.Header["Access-Control-Request-Headers"]; ok {
			h.Set("Access-Control-Allow-Headers", strings.Join(requested, ", "))
		}
		w.WriteHeader(http.StatusNoContent)
	})
}

func RehearsalHandler() http.Handler {
	a := &App{
		cfg: &Config{ServerVersion: serverVersion, MCPContractVersion: mcpContractVersion, AgentMode: defaultAgentMode},
		up:  &Upstream{HTTP: rehearsalTransport{}},
	}
	mux := http.NewServeMux()
	a.registerPublicRoutes(func(pattern string, handler http.HandlerFunc) {
		mux.Handle(pattern, handler)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusNotFound, O(
			F("message", fmt.Sprintf("Route %s:%s not found", r.Method, r.URL.RequestURI())),
			F("error", "Not Found"),
			F("statusCode", float64(http.StatusNotFound)),
		))
	})
	return publicCORS(mux)
}

type rehearsalTransport struct{}

func (rehearsalTransport) Do(r *http.Request) (*http.Response, error) {
	if r.Method != http.MethodGet || r.URL.Scheme != "https" || r.URL.Host != "api.jup.ag" {
		return nil, fmt.Errorf("request outside rehearsal fixtures")
	}
	query := r.URL.Query()
	var data any
	switch r.URL.Path {
	case "/price/v3":
		mint := query.Get("ids")
		if token := ByMint(mint); token != nil && token.Symbol != "NVDAx" {
			data = O(F(mint, O(F("usdPrice", 101.25), F("priceChange24h", 2.5))))
		}
	case "/tokens/v2/search":
		if token := ByMint(query.Get("query")); token != nil && token.Symbol != "NVDAx" {
			data = []any{O(F("id", token.Mint), F("isVerified", true))}
		}
	}
	status := http.StatusOK
	if data == nil {
		status = http.StatusServiceUnavailable
	}
	return &http.Response{
		StatusCode: status,
		Body:       io.NopCloser(strings.NewReader(string(MarshalJS(data)))),
	}, nil
}
