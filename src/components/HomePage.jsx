import { useState, useRef, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { motion, AnimatePresence } from 'framer-motion'
import LoadingAnimation from './LoadingAnimation'
import ParticleBackground from './ParticleBackground'
import axios from 'axios'

const ANALYZE_ENDPOINT = import.meta.env.VITE_ANALYZE_ENDPOINT || '/analyze'
const ANALYZE_STREAM_ENDPOINT = import.meta.env.VITE_ANALYZE_STREAM_ENDPOINT || `${ANALYZE_ENDPOINT}/stream`

const SAMPLE_REPOS = [
  'https://github.com/facebook/react',
  'https://github.com/microsoft/vscode',
  'https://github.com/torvalds/linux',
]

const heroStagger = {
  hidden: { opacity: 0 },
  show: {
    opacity: 1,
    transition: {
      staggerChildren: 0.12,
      delayChildren: 0.08,
    },
  },
}

const heroItem = {
  hidden: { opacity: 0, y: 24 },
  show: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.65, ease: [0.22, 1, 0.36, 1] },
  },
}

export default function HomePage({ onAnalysisComplete }) {
  const [repoUrl, setRepoUrl] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [placeholder, setPlaceholder] = useState(0)
  const [steps, setSteps] = useState([])
  const [degraded, setDegraded] = useState(false)
  const navigate = useNavigate()
  const inputRef = useRef(null)
  const streamRef = useRef(null)

  useEffect(() => {
    const id = setInterval(() => setPlaceholder((p) => (p + 1) % SAMPLE_REPOS.length), 3000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => () => streamRef.current?.close(), [])

  const finish = (data, url) => {
    if (onAnalysisComplete) onAnalysisComplete(data, url)
    navigate('/dashboard', { state: { data, repoUrl: url } })
  }

  const describeAxiosError = (err) => {
    const backendMessage = err?.response?.data?.detail
    if (err?.code === 'ECONNABORTED') return 'Analysis timed out after 120 seconds. Please try again.'
    if (err?.code === 'ERR_NETWORK' || !err?.response) {
      return 'Backend API is not reachable. Run `npm run dev` from project root and try again.'
    }
    return backendMessage || 'Analysis failed. Please try again.'
  }

  // Fallback for environments where the SSE stream cannot be opened: one blocking
  // POST, and the loading screen says so instead of faking step-by-step progress.
  const runBlockingAnalyze = async (url) => {
    setDegraded(true)
    try {
      const res = await axios.post(ANALYZE_ENDPOINT, { repo_url: url }, { timeout: 120000 })
      finish(res.data, url)
    } catch (err) {
      setError(describeAxiosError(err))
      setLoading(false)
      setDegraded(false)
    }
  }

  const handleAnalyze = (e) => {
    e.preventDefault()
    if (!repoUrl.trim()) { setError('Please enter a GitHub repository URL'); return }
    if (!repoUrl.includes('github.com')) { setError('Please enter a valid GitHub URL'); return }

    const url = repoUrl.trim()
    setError('')
    setSteps([])
    setDegraded(false)
    setLoading(true)

    if (typeof window === 'undefined' || typeof window.EventSource === 'undefined') {
      runBlockingAnalyze(url)
      return
    }

    const source = new EventSource(`${ANALYZE_STREAM_ENDPOINT}?repo_url=${encodeURIComponent(url)}`)
    streamRef.current = source
    let receivedAnyEvent = false

    source.onmessage = (event) => {
      let payload
      try {
        payload = JSON.parse(event.data)
      } catch {
        return
      }
      receivedAnyEvent = true

      if (payload.type === 'plan') {
        setSteps(payload.steps.map((step) => ({ ...step, status: 'pending' })))
        return
      }

      if (payload.type === 'step') {
        setSteps((prev) => prev.map((step) => (
          step.id === payload.id
            ? { ...step, status: payload.status, detail: payload.detail || step.detail }
            : step
        )))
        return
      }

      if (payload.type === 'result') {
        source.close()
        streamRef.current = null
        finish(payload.payload, url)
        return
      }

      if (payload.type === 'error') {
        source.close()
        streamRef.current = null
        setError(payload.detail || 'Analysis failed. Please try again.')
        setLoading(false)
      }
    }

    source.onerror = () => {
      source.close()
      streamRef.current = null
      // Stream never produced anything (proxy or platform buffering): retry blocking.
      if (!receivedAnyEvent) {
        runBlockingAnalyze(url)
        return
      }
      setError('Connection to the analyzer was lost mid-scan. Please try again.')
      setLoading(false)
    }
  }

  if (loading) return <LoadingAnimation repoUrl={repoUrl} steps={steps} degraded={degraded} />

  return (
    <div className="relative min-h-screen flex flex-col items-center justify-center overflow-hidden grid-bg cinematic-shell">
      <ParticleBackground />

      {/* Ambient blobs */}
      <div className="absolute top-1/4 left-1/4 w-96 h-96 rounded-full opacity-10"
        style={{ background: 'radial-gradient(circle, #6366f1, transparent)', filter: 'blur(80px)', transform: 'translate(-50%,-50%)' }} />
      <div className="absolute bottom-1/4 right-1/4 w-80 h-80 rounded-full opacity-10"
        style={{ background: 'radial-gradient(circle, #06b6d4, transparent)', filter: 'blur(80px)', transform: 'translate(50%,50%)' }} />

      <motion.div
        variants={heroStagger}
        initial="hidden"
        animate="show"
        className="relative z-10 flex flex-col items-center px-6 max-w-3xl w-full">

        <motion.p variants={heroItem}
          className="text-xs md:text-sm uppercase tracking-[0.2em] text-slate-400 mb-4">
          Fullstack Repository Intelligence
        </motion.p>

        {/* Logo badge */}
        <motion.div variants={heroItem}
          className="flex items-center gap-2 mb-8 px-4 py-2 rounded-full"
          style={{ background: 'rgba(99,102,241,0.12)', border: '1px solid rgba(99,102,241,0.3)' }}>
          <span className="text-indigo-400 text-sm font-semibold tracking-widest uppercase">AI-Powered</span>
          <span className="w-1 h-1 rounded-full bg-indigo-400 animate-pulse" />
          <span className="text-indigo-300 text-sm">Repository Intelligence</span>
        </motion.div>

        {/* Heading */}
        <motion.h1 variants={heroItem}
          className="text-center font-black mb-4 leading-tight"
          style={{ fontSize: 'clamp(2.5rem, 6vw, 5rem)' }}>
          <span className="shimmer-text">RepoScan AI</span>
          <br />
          <span className="text-white">analyzes your code</span>
        </motion.h1>

        <motion.p variants={heroItem}
          className="text-slate-400 text-center text-lg mb-12 max-w-xl">
          Deep security audits · code smell detection · dependency risks · developer reputation — all in one score.
        </motion.p>

        {/* Input form */}
        <motion.form onSubmit={handleAnalyze} variants={heroItem}
          whileHover={{ y: -4, transition: { duration: 0.25 } }} className="w-full">
          <div className="glass-card holo-border p-2 flex gap-3">
            {/* GitHub icon */}
            <div className="flex items-center pl-3 shrink-0">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" className="text-slate-400">
                <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57
                  0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695
                  -.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99
                  .105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225
                  -.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405
                  c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225
                  0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3
                  0 .315.225.69.825.57A12.02 12.02 0 0 0 24 12c0-6.63-5.37-12-12-12z" />
              </svg>
            </div>
            <input
              ref={inputRef}
              type="url"
              value={repoUrl}
              onChange={(e) => { setRepoUrl(e.target.value); setError('') }}
              placeholder={SAMPLE_REPOS[placeholder]}
              className="flex-1 bg-transparent text-white placeholder-slate-500 outline-none text-base py-3 font-mono"
              style={{ fontFamily: "'JetBrains Mono', monospace" }}
            />
            <button type="submit"
              className="btn-glow px-6 py-3 text-sm font-bold tracking-wide rounded-xl shrink-0"
              style={{ minWidth: '120px' }}>
              <span className="relative z-10">Analyze →</span>
            </button>
          </div>

          <AnimatePresence>
            {error && (
              <motion.p initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
                className="text-red-400 text-sm mt-3 text-center">{error}</motion.p>
            )}
          </AnimatePresence>
        </motion.form>

        {/* Feature pills */}
        <motion.div variants={heroItem}
          className="flex flex-wrap justify-center gap-3 mt-10">
          {[
            { icon: '🔒', label: 'Security Audit' },
            { icon: '🧹', label: 'Code Smells' },
            { icon: '📚', label: 'Docs Quality' },
            { icon: '📦', label: 'Dependency Risks' },
            { icon: '👤', label: 'Dev Reputation' },
          ].map(({ icon, label }) => (
            <motion.div key={label}
              whileHover={{ y: -3, scale: 1.03 }}
              transition={{ type: 'spring', stiffness: 320, damping: 22 }}
              className="flex items-center gap-2 px-4 py-2 rounded-full text-sm text-slate-300"
              style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)' }}>
              <span>{icon}</span><span>{label}</span>
            </motion.div>
          ))}
        </motion.div>

        {/* Stats row */}
        <motion.div variants={heroItem}
          className="grid grid-cols-3 gap-6 mt-14 w-full max-w-lg">
          {[
            { value: '50+', label: 'Metrics analyzed' },
            { value: '< 2min', label: 'Analysis time' },
            { value: 'AI', label: 'Multi-agent' },
          ].map(({ value, label }) => (
            <motion.div key={label}
              whileHover={{ y: -4 }}
              transition={{ type: 'spring', stiffness: 320, damping: 24 }}
              className="text-center">
              <div className="text-2xl font-black shimmer-text">{value}</div>
              <div className="text-xs text-slate-500 mt-1">{label}</div>
            </motion.div>
          ))}
        </motion.div>
      </motion.div>
    </div>
  )
}
