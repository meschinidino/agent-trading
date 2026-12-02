package onda

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestFullAppPublicPreflight(t *testing.T) {
	app, err := New(DefaultConfig(), ":memory:", &NewFixtureUpstream().Upstream)
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	handler := app.Handler()

	for _, tc := range []struct {
		path   string
		status int
		origin string
	}{
		{"/health", http.StatusNoContent, "https://app.test"},
		{"/api/v1/assets/SPYx", http.StatusNoContent, "https://app.test"},
		{"/api/v1/me", http.StatusNotFound, ""},
	} {
		req := httptest.NewRequest(http.MethodOptions, tc.path, nil)
		req.Header.Set("Origin", "https://app.test")
		req.Header.Set("Access-Control-Request-Method", "GET")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != tc.status || rec.Header().Get("Access-Control-Allow-Origin") != tc.origin {
			t.Errorf("%s: status = %d, allowed origin = %q", tc.path, rec.Code, rec.Header().Get("Access-Control-Allow-Origin"))
		}
	}
}
