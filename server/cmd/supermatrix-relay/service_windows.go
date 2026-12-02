//go:build windows

package main

import (
	"context"
	"log"

	"golang.org/x/sys/windows/svc"
)

// isWindowsService reports whether the service control manager started us.
func isWindowsService() bool {
	ok, err := svc.IsWindowsService()
	return err == nil && ok
}

// runService runs the relay under the service control manager, which needs
// to hear "running" soon after start and "stopped" after a stop request, or
// it kills the process. The service name comes from the SCM, so any name
// given to sc.exe create works.
func runService() error {
	return svc.Run("", relayService{})
}

type relayService struct{}

func (relayService) Execute(_ []string, req <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	const accepts = svc.AcceptStop | svc.AcceptShutdown
	status <- svc.Status{State: svc.StartPending}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		run(ctx)
	}()
	status <- svc.Status{State: svc.Running, Accepts: accepts}

	for {
		select {
		case <-done:
			// The relay stopped on its own; report an error so the
			// service's recovery actions restart it.
			status <- svc.Status{State: svc.StopPending}
			return false, 1
		case c := <-req:
			switch c.Cmd {
			case svc.Interrogate:
				status <- c.CurrentStatus
			case svc.Stop, svc.Shutdown:
				log.Printf("service stop requested")
				status <- svc.Status{State: svc.StopPending}
				cancel()
				<-done
				return false, 0
			}
		}
	}
}
