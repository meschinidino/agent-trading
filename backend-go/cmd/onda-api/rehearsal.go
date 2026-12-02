package main

import (
	"fmt"
	"net"
	"net/http"
	"strconv"
	"time"

	"onda/backend-go/internal/onda"
)

func serveRehearsal(port int) error {
	listener, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		return err
	}
	defer listener.Close()

	server := &http.Server{
		Handler:           onda.RehearsalHandler(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	fmt.Printf("Onda rehearsal: http://%s\n", listener.Addr())
	return server.Serve(listener)
}
