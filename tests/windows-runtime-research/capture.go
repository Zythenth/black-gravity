package main

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == "git" {
		fmt.Println("CAPTURE_BEGIN")
		output, err := exec.Command("git.exe", "--version").Output()
		if err != nil || !strings.HasPrefix(string(output), "git version ") {
			fmt.Fprintf(os.Stderr, "Go Git capture: %v; stdout=%q\n", err, output)
			os.Exit(1)
		}
		fmt.Print(string(output))
		fmt.Println("CAPTURE_OK")
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "echo" {
		if _, err := io.Copy(os.Stdout, os.Stdin); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Fprint(os.Stderr, "child stderr")
		return
	}
	executable, err := os.Executable()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println("CAPTURE_BEGIN")
	child := exec.Command(executable, "echo")
	child.Stdin = strings.NewReader("child stdout")
	var stdout, stderr bytes.Buffer
	child.Stdout, child.Stderr = &stdout, &stderr
	err = child.Run()
	if err != nil || stdout.String() != "child stdout" || stderr.String() != "child stderr" {
		fmt.Fprintf(os.Stderr, "Go capture: %v; stdout=%q; stderr=%q\n", err, &stdout, &stderr)
		os.Exit(1)
	}
	fmt.Println("CAPTURE_OK")
}
