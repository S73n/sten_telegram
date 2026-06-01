import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import Peer from 'simple-peer/simplepeer.min.js'
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
  updateProfile,
  type User,
} from 'firebase/auth'
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore'
import { auth, db, isFirebaseConfigured } from './firebase'

type UserDoc = {
  uid: string
  email: string
  displayName: string
  photoURL?: string
}

type Message = {
  senderId: string
  senderName: string
  senderPhoto?: string
  text?: string
  imageUrl?: string
  createdAt?: { seconds: number; nanoseconds: number }
}

type Contact = {
  id: string
  name: string
  photoURL?: string
  isBot?: boolean
  kind: 'bot' | 'user' | 'group'
}

type GroupDoc = {
  name: string
  photoURL?: string
  memberIds: string[]
  createdBy: string
}

type ChatSummary = {
  id: string
  lastMessage?: string
  lastSenderId?: string
  updatedAt?: { seconds: number; nanoseconds: number }
}

const aiContact: Contact = {
  id: 'ai-bot',
  name: 'Jaanus Kukk',
  photoURL: 'https://api.dicebear.com/9.x/bottts/svg?seed=telegrambot',
  isBot: true,
  kind: 'bot',
}

const getChatId = (a: string, b: string) => [a, b].sort().join('__')
const getGroupContactId = (groupId: string) => `group:${groupId}`
const getGroupIdFromContactId = (contactId: string) => contactId.replace('group:', '')

const formatTime = (createdAt?: { seconds: number; nanoseconds: number }) => {
  if (!createdAt?.seconds) {
    return ''
  }
  return new Date(createdAt.seconds * 1000).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  })
}

const formatContactDate = (updatedAt?: { seconds: number; nanoseconds: number }) => {
  if (!updatedAt?.seconds) {
    return ''
  }
  const date = new Date(updatedAt.seconds * 1000)
  const today = new Date()
  const sameDay =
    date.getDate() === today.getDate() &&
    date.getMonth() === today.getMonth() &&
    date.getFullYear() === today.getFullYear()
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  }
  return date.toLocaleDateString([], { month: 'numeric', day: 'numeric', year: '2-digit' })
}

const askGemini = async (prompt: string) => {
  const apiKey = import.meta.env.VITE_GEMINI_API_KEY
  if (!apiKey) {
    return `AI demo reply: "${prompt}"\n\n(Set VITE_GEMINI_API_KEY in .env to enable real AI responses.)`
  }

  const quotaFallback = `Demo AI reply: "${prompt}"\n\n(Gemini credits are depleted, so this is a fallback demo response.)`

  const headers = {
    'Content-Type': 'application/json',
    'x-goog-api-key': apiKey,
  }

  const postToModel = async (model: string) => {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
        }),
      },
    )

    if (response.ok) {
      const data = await response.json()
      return data?.candidates?.[0]?.content?.parts?.[0]?.text ?? 'AI could not generate a reply.'
    }

    const errorPayload = await response.json().catch(() => ({}))
    const message = errorPayload?.error?.message || `Request failed (${response.status}).`
    if (/credits are depleted|quota|resource_exhausted/i.test(message)) {
      return quotaFallback
    }
    return `AI error: ${message}`
  }

  const preferredModels = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash-latest']

  for (const model of preferredModels) {
    const result = await postToModel(model)
    if (!result.startsWith('AI error: models/')) {
      return result
    }
  }

  const modelsResponse = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
    headers: { 'x-goog-api-key': apiKey },
  })

  if (!modelsResponse.ok) {
    const fallback = await modelsResponse.json().catch(() => ({}))
    const message = fallback?.error?.message || 'Unable to list available Gemini models.'
    if (/credits are depleted|quota|resource_exhausted/i.test(message)) {
      return quotaFallback
    }
    return `AI error: ${message}`
  }

  const modelData = await modelsResponse.json()
  const availableModel =
    (modelData?.models as Array<{ name?: string; supportedGenerationMethods?: string[] }> | undefined)
      ?.find(
        (model) =>
          model.name?.startsWith('models/gemini') &&
          model.supportedGenerationMethods?.includes('generateContent'),
      )
      ?.name?.replace('models/', '') || ''

  if (!availableModel) {
    return 'AI error: No generateContent-capable Gemini model is available for this key.'
  }

  return postToModel(availableModel)
}

const fileToDataUrl = async (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('Could not read selected image file.'))
    reader.readAsDataURL(file)
  })

const resizeImage = async (file: File, maxSide = 720, quality = 0.75) => {
  const dataUrl = await fileToDataUrl(file)
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('Could not decode selected image file.'))
    img.src = dataUrl
  })

  const scale = Math.min(maxSide / image.width, maxSide / image.height, 1)
  const width = Math.max(1, Math.round(image.width * scale))
  const height = Math.max(1, Math.round(image.height * scale))

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) {
    return dataUrl
  }
  context.drawImage(image, 0, 0, width, height)
  return canvas.toDataURL('image/jpeg', quality)
}

function App() {
  type MenuPanel = 'none' | 'profile' | 'settings' | 'calls' | 'new-group'

  const [currentUser, setCurrentUser] = useState<User | null>(null)
  const [loadingAuth, setLoadingAuth] = useState(true)
  const [isRegister, setIsRegister] = useState(false)
  const [authName, setAuthName] = useState('')
  const [authEmail, setAuthEmail] = useState('')
  const [authPassword, setAuthPassword] = useState('')
  const [authError, setAuthError] = useState('')

  const [users, setUsers] = useState<UserDoc[]>([])
  const [groups, setGroups] = useState<Array<GroupDoc & { id: string }>>([])
  const [chatSummaries, setChatSummaries] = useState<Record<string, ChatSummary>>({})
  const [activeContactId, setActiveContactId] = useState<string>('ai-bot')
  const [messages, setMessages] = useState<Array<Message & { id: string }>>([])
  const [draft, setDraft] = useState('')
  const [status, setStatus] = useState('')
  const [isMenuOpen, setIsMenuOpen] = useState(false)
  const [currentUserPhoto, setCurrentUserPhoto] = useState('')
  const [menuPanel, setMenuPanel] = useState<MenuPanel>('none')
  const [isNightMode, setIsNightMode] = useState(true)
  const [settingsDisplayName, setSettingsDisplayName] = useState('')
  const [newGroupName, setNewGroupName] = useState('')
  const [newGroupMembers, setNewGroupMembers] = useState<string[]>([])
  const [groupEditName, setGroupEditName] = useState('')

  const [localStream, setLocalStream] = useState<MediaStream | null>(null)
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null)
  const [incomingOffer, setIncomingOffer] = useState<unknown | null>(null)
  const peerRef = useRef<Peer.Instance | null>(null)
  const hasAppliedAnswerRef = useRef(false)
  const localVideoRef = useRef<HTMLVideoElement>(null)
  const remoteVideoRef = useRef<HTMLVideoElement>(null)
  const chatImageInputRef = useRef<HTMLInputElement>(null)
  const messagesRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!isFirebaseConfigured) {
      setLoadingAuth(false)
      return
    }

    const unsub = onAuthStateChanged(auth, (user) => {
      setCurrentUser(user)
      setLoadingAuth(false)
    })
    return () => unsub()
  }, [])

  useEffect(() => {
    if (!currentUser) {
      return
    }

    const usersRef = collection(db, 'users')
    const unsub = onSnapshot(usersRef, (snapshot) => {
      const fetched = snapshot.docs.map((item) => item.data() as UserDoc)
      setUsers(fetched.filter((user) => user.uid !== currentUser.uid))
    })
    return () => unsub()
  }, [currentUser])

  useEffect(() => {
    if (!currentUser) {
      setGroups([])
      return
    }
    const groupsRef = collection(db, 'groups')
    const groupsQuery = query(groupsRef, where('memberIds', 'array-contains', currentUser.uid))
    const unsub = onSnapshot(groupsQuery, (snapshot) => {
      setGroups(snapshot.docs.map((item) => ({ id: item.id, ...(item.data() as GroupDoc) })))
    })
    return () => unsub()
  }, [currentUser])

  useEffect(() => {
    if (!currentUser) {
      setChatSummaries({})
      return
    }
    const chatsRef = collection(db, 'chats')
    const chatsQuery = query(chatsRef, where('participants', 'array-contains', currentUser.uid))
    const unsub = onSnapshot(chatsQuery, (snapshot) => {
      const nextSummaries: Record<string, ChatSummary> = {}
      snapshot.docs.forEach((item) => {
        const data = item.data() as ChatSummary
        nextSummaries[item.id] = {
          id: item.id,
          lastMessage: data.lastMessage || '',
          lastSenderId: data.lastSenderId || '',
          updatedAt: data.updatedAt,
        }
      })
      setChatSummaries(nextSummaries)
    })
    return () => unsub()
  }, [currentUser])

  useEffect(() => {
    if (!currentUser) {
      setCurrentUserPhoto('')
      return
    }
    const userDocRef = doc(db, 'users', currentUser.uid)
    const unsub = onSnapshot(userDocRef, (snapshot) => {
      const data = snapshot.data() as UserDoc | undefined
      setCurrentUserPhoto(data?.photoURL || '')
    })
    return () => unsub()
  }, [currentUser])

  const contacts = useMemo<Contact[]>(() => {
    const userContacts: Contact[] = users.map((user) => ({
      id: user.uid,
      name: user.displayName || user.email,
      photoURL: user.photoURL,
      kind: 'user',
    }))
    const groupContacts: Contact[] = groups.map((group) => ({
      id: getGroupContactId(group.id),
      name: group.name,
      photoURL: group.photoURL || 'https://api.dicebear.com/9.x/shapes/svg?seed=group',
      kind: 'group',
    }))
    return [aiContact, ...groupContacts, ...userContacts]
  }, [groups, users])
  const sortedContacts = useMemo(() => {
    if (!currentUser) {
      return contacts
    }
    const rank = (contact: Contact) => {
      const chatId =
        contact.kind === 'group'
          ? `group__${getGroupIdFromContactId(contact.id)}`
          : getChatId(currentUser.uid, contact.id)
      return chatSummaries[chatId]?.updatedAt?.seconds ?? 0
    }
    return [...contacts].sort((a, b) => rank(b) - rank(a))
  }, [chatSummaries, contacts, currentUser])
  const nonBotContacts = useMemo(
    () => contacts.filter((contact) => contact.kind === 'user'),
    [contacts],
  )

  const activeContact = contacts.find((contact) => contact.id === activeContactId) ?? aiContact
  const activeGroup =
    activeContact.kind === 'group'
      ? groups.find((group) => getGroupContactId(group.id) === activeContact.id)
      : undefined
  const activeChatId = currentUser
    ? activeContact.kind === 'group'
      ? `group__${getGroupIdFromContactId(activeContact.id)}`
      : getChatId(currentUser.uid, activeContact.id)
    : ''

  useEffect(() => {
    if (!activeChatId) {
      setMessages([])
      return
    }
    const messageRef = collection(db, 'chats', activeChatId, 'messages')
    const messageQuery = query(messageRef, orderBy('createdAt', 'asc'))
    const unsub = onSnapshot(messageQuery, (snapshot) => {
      setMessages(snapshot.docs.map((item) => ({ ...(item.data() as Message), id: item.id })))
    })
    return () => unsub()
  }, [activeChatId])

  useEffect(() => {
    if (!currentUser || !activeChatId) {
      return
    }

    const callDocRef = doc(db, 'calls', activeChatId)
    const unsub = onSnapshot(callDocRef, (snapshot) => {
      const data = snapshot.data()
      if (!data) {
        return
      }

      if (
        data.calleeId === currentUser.uid &&
        data.offer &&
        !data.answer &&
        !peerRef.current &&
        !incomingOffer
      ) {
        setIncomingOffer(data.offer)
        setStatus('Incoming call. Click Accept to join.')
      }

      if (data.callerId === currentUser.uid && data.answer && peerRef.current && !hasAppliedAnswerRef.current) {
        try {
          peerRef.current.signal(data.answer)
          hasAppliedAnswerRef.current = true
          setStatus('Call connected.')
        } catch {
          setStatus('Call setup failed while applying answer.')
          cleanupCall()
        }
      }

      if (data.status === 'ended') {
        setStatus('Call ended.')
        cleanupCall()
      }
    })
    return () => unsub()
  }, [activeChatId, currentUser, incomingOffer])

  useEffect(() => {
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = localStream
    }
  }, [localStream])

  useEffect(() => {
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = remoteStream
    }
  }, [remoteStream])

  useEffect(() => {
    if (!isMenuOpen) {
      return
    }

    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsMenuOpen(false)
      }
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [isMenuOpen])

  useEffect(() => {
    if (!messagesRef.current) {
      return
    }
    window.requestAnimationFrame(() => {
      if (!messagesRef.current) {
        return
      }
      messagesRef.current.scrollTop = messagesRef.current.scrollHeight
    })
  }, [activeChatId, messages.length])

  useEffect(() => {
    document.body.setAttribute('data-theme', isNightMode ? 'night' : 'day')
  }, [isNightMode])

  useEffect(() => {
    if (!currentUser) {
      return
    }
    setSettingsDisplayName(currentUser.displayName || currentUser.email || 'User')
  }, [currentUser])

  useEffect(() => {
    if (activeGroup) {
      setGroupEditName(activeGroup.name)
    } else {
      setGroupEditName('')
    }
  }, [activeGroup])

  const saveUserDoc = async (user: User, displayName: string, photoURL?: string) => {
    let savedPhoto = photoURL ?? user.photoURL ?? ''
    if (!photoURL) {
      const existing = await getDoc(doc(db, 'users', user.uid))
      const existingPhoto = (existing.data() as UserDoc | undefined)?.photoURL
      if (existingPhoto) {
        savedPhoto = existingPhoto
      }
    }

    await setDoc(
      doc(db, 'users', user.uid),
      {
        uid: user.uid,
        email: user.email,
        displayName,
        photoURL: savedPhoto,
      },
      { merge: true },
    )
  }

  const handleAuthSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setAuthError('')
    try {
      if (isRegister) {
        const result = await createUserWithEmailAndPassword(auth, authEmail, authPassword)
        const displayName = authName.trim() || authEmail.split('@')[0]
        await updateProfile(result.user, { displayName })
        await saveUserDoc(result.user, displayName)
      } else {
        const result = await signInWithEmailAndPassword(auth, authEmail, authPassword)
        await saveUserDoc(result.user, result.user.displayName || result.user.email || 'User')
      }
      setAuthPassword('')
    } catch (error) {
      setAuthError((error as Error).message)
    }
  }

  const writeMessage = async (payload: { text?: string; imageUrl?: string; senderId: string; senderName: string; senderPhoto?: string }) => {
    if (!activeChatId || !currentUser) {
      return
    }
    await addDoc(collection(db, 'chats', activeChatId, 'messages'), {
      ...payload,
      createdAt: serverTimestamp(),
    })

    await setDoc(
      doc(db, 'chats', activeChatId),
      {
        participants:
          activeContact.kind === 'group'
            ? groups.find((group) => getGroupContactId(group.id) === activeContact.id)?.memberIds || []
            : [currentUser.uid, activeContact.id],
        groupId: activeContact.kind === 'group' ? getGroupIdFromContactId(activeContact.id) : null,
        updatedAt: serverTimestamp(),
        lastMessage: payload.text || (payload.imageUrl ? 'Image' : ''),
        lastSenderId: payload.senderId,
      },
      { merge: true },
    )
  }

  const handleSend = async (event?: FormEvent, imageFile?: File) => {
    event?.preventDefault()
    if (!currentUser || (!draft.trim() && !imageFile)) {
      return
    }

    setStatus('')
    const outgoingText = draft.trim()
    setDraft('')

    try {
      let imageUrl = ''
      if (imageFile) {
        imageUrl = await resizeImage(imageFile)
      }

      await writeMessage({
        senderId: currentUser.uid,
        senderName: currentUser.displayName || currentUser.email || 'You',
        senderPhoto: currentUserPhoto || '',
        text: outgoingText,
        imageUrl,
      })

      if (activeContact.isBot && outgoingText) {
        const aiText = await askGemini(outgoingText)
        window.setTimeout(async () => {
          await writeMessage({
            senderId: aiContact.id,
            senderName: aiContact.name,
            senderPhoto: aiContact.photoURL,
            text: aiText,
          })
        }, 800)
      }
    } catch (error) {
      setStatus(`Send failed: ${(error as Error).message}`)
    }
  }

  const handleChatImagePick = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget
    const file = input.files?.[0]
    if (!file) {
      return
    }
    await handleSend(undefined, file)
    input.value = ''
  }

  const handleProfileImage = async (event: ChangeEvent<HTMLInputElement>) => {
    if (!currentUser) {
      return
    }
    const file = event.currentTarget.files?.[0]
    if (!file) {
      return
    }
    try {
      const url = await resizeImage(file, 320, 0.8)
      await saveUserDoc(currentUser, currentUser.displayName || currentUser.email || 'User', url)
      setCurrentUserPhoto(url)
      setStatus('Profile photo updated.')
    } catch (error) {
      setStatus(`Profile update failed: ${(error as Error).message}`)
    }
  }

  const handleDisplayNameSave = async (event: FormEvent) => {
    event.preventDefault()
    if (!currentUser) {
      return
    }
    const nextName = settingsDisplayName.trim()
    if (!nextName) {
      setStatus('Display name cannot be empty.')
      return
    }

    try {
      await updateProfile(currentUser, { displayName: nextName })
      await saveUserDoc(currentUser, nextName)
      setStatus('Settings saved.')
    } catch (error) {
      setStatus(`Could not save settings: ${(error as Error).message}`)
    }
  }

  const handleCreateGroup = async (event: FormEvent) => {
    event.preventDefault()
    if (!currentUser) {
      return
    }
    const name = newGroupName.trim()
    if (!name) {
      setStatus('Group name is required.')
      return
    }

    const memberIds = Array.from(new Set([currentUser.uid, ...newGroupMembers]))
    if (memberIds.length < 2) {
      setStatus('Choose at least one more member for the group.')
      return
    }

    try {
      const created = await addDoc(collection(db, 'groups'), {
        name,
        memberIds,
        createdBy: currentUser.uid,
        createdAt: serverTimestamp(),
      })
      setActiveContactId(getGroupContactId(created.id))
      setMenuPanel('none')
      setIsMenuOpen(false)
      setNewGroupName('')
      setNewGroupMembers([])
      setStatus(`Group "${name}" created.`)
    } catch (error) {
      setStatus(`Could not create group: ${(error as Error).message}`)
    }
  }

  const handleGroupProfileImage = async (event: ChangeEvent<HTMLInputElement>) => {
    if (!activeGroup) {
      return
    }
    const file = event.currentTarget.files?.[0]
    if (!file) {
      return
    }
    try {
      const photoURL = await resizeImage(file, 320, 0.8)
      await setDoc(
        doc(db, 'groups', activeGroup.id),
        {
          photoURL,
        },
        { merge: true },
      )
      setStatus('Group photo updated.')
    } catch (error) {
      setStatus(`Could not update group photo: ${(error as Error).message}`)
    } finally {
      event.currentTarget.value = ''
    }
  }

  const handleSaveGroupProfile = async (event: FormEvent) => {
    event.preventDefault()
    if (!activeGroup) {
      return
    }
    const name = groupEditName.trim()
    if (!name) {
      setStatus('Group name cannot be empty.')
      return
    }
    try {
      await setDoc(
        doc(db, 'groups', activeGroup.id),
        {
          name,
        },
        { merge: true },
      )
      setStatus('Group profile saved.')
    } catch (error) {
      setStatus(`Could not save group profile: ${(error as Error).message}`)
    }
  }

  const handleDeleteGroup = async () => {
    if (!activeGroup) {
      return
    }
    const confirmed = window.confirm(
      `Delete group "${activeGroup.name}"? This removes the group from all members.`,
    )
    if (!confirmed) {
      return
    }
    try {
      await deleteDoc(doc(db, 'groups', activeGroup.id))
      setActiveContactId(aiContact.id)
      setMenuPanel('none')
      setStatus(`Group "${activeGroup.name}" deleted.`)
    } catch (error) {
      setStatus(`Could not delete group: ${(error as Error).message}`)
    }
  }

  const setupPeer = (initiator: boolean, stream: MediaStream) => {
    const peer = new Peer({
      initiator,
      trickle: false,
      stream,
      config: {
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
      },
    })
    peer.on('stream', (incomingStream: MediaStream) => {
      setRemoteStream(incomingStream)
      setStatus('Call connected.')
    })
    peer.on('close', () => cleanupCall())
    peer.on('error', (error) => {
      setStatus(`Call error: ${error.message || 'Peer connection failed.'}`)
      cleanupCall()
    })
    peerRef.current = peer
    return peer
  }

  const getCallStream = async () => {
    try {
      const fullStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
      return { stream: fullStream, mode: 'video+audio' as const }
    } catch {
      const audioOnlyStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false })
      return { stream: audioOnlyStream, mode: 'audio-only' as const }
    }
  }

  const startCall = async () => {
    if (!currentUser || !activeChatId || activeContact.kind !== 'user') {
      return
    }
    try {
      setStatus('Requesting camera and microphone...')
      hasAppliedAnswerRef.current = false
      const { stream, mode } = await getCallStream()
      setLocalStream(stream)
      const peer = setupPeer(true, stream)
      setStatus(mode === 'audio-only' ? 'Calling (audio only)...' : 'Calling...')

      peer.on('signal', async (offer: Peer.SignalData) => {
        await setDoc(
          doc(db, 'calls', activeChatId),
          {
            callerId: currentUser.uid,
            calleeId: activeContact.id,
            offer,
            answer: null,
            status: 'ringing',
            updatedAt: serverTimestamp(),
          },
          { merge: true },
        )
      })
    } catch (error) {
      setStatus(
        `Could not start call: ${(error as Error).message || 'Allow camera/microphone permission and try again.'}`,
      )
      cleanupCall()
    }
  }

  const acceptCall = async () => {
    if (!currentUser || !activeChatId || !incomingOffer) {
      return
    }
    try {
      setStatus('Joining call...')
      const { stream, mode } = await getCallStream()
      setLocalStream(stream)
      const peer = setupPeer(false, stream)
      setStatus(mode === 'audio-only' ? 'Joined in audio-only mode.' : 'Joining call...')
      peer.on('signal', async (answer: Peer.SignalData) => {
        await setDoc(
          doc(db, 'calls', activeChatId),
          {
            answer,
            status: 'connected',
            updatedAt: serverTimestamp(),
          },
          { merge: true },
        )
      })
      peer.signal(incomingOffer as Peer.SignalData)
      setIncomingOffer(null)
    } catch (error) {
      setStatus(`Could not accept call: ${(error as Error).message || 'Please check permissions and retry.'}`)
      cleanupCall()
    }
  }

  const cleanupCall = () => {
    if (peerRef.current) {
      peerRef.current.destroy()
      peerRef.current = null
    }
    localStream?.getTracks().forEach((track) => track.stop())
    remoteStream?.getTracks().forEach((track) => track.stop())
    setLocalStream(null)
    setRemoteStream(null)
    setIncomingOffer(null)
    hasAppliedAnswerRef.current = false
  }

  const endCall = async () => {
    if (activeChatId) {
      await setDoc(
        doc(db, 'calls', activeChatId),
        {
          status: 'ended',
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      )
    }
    setStatus('Call ended.')
    cleanupCall()
  }

  if (!isFirebaseConfigured) {
    return (
      <div className="center-message">
        <h1>Telegram Demo Clone</h1>
        <p>Add Firebase keys in `.env` first (see README).</p>
      </div>
    )
  }

  if (loadingAuth) {
    return <div className="center-message">Loading...</div>
  }

  if (!currentUser) {
    return (
      <div className="auth-wrap">
        <form className="auth-card" onSubmit={handleAuthSubmit}>
          <h1>Telegram Demo</h1>
          <p>{isRegister ? 'Create your account' : 'Sign in to continue'}</p>
          {isRegister && (
            <input
              placeholder="Display name"
              value={authName}
              onChange={(event) => setAuthName(event.target.value)}
              required
            />
          )}
          <input
            type="email"
            placeholder="Email"
            value={authEmail}
            onChange={(event) => setAuthEmail(event.target.value)}
            required
          />
          <input
            type="password"
            placeholder="Password"
            value={authPassword}
            onChange={(event) => setAuthPassword(event.target.value)}
            required
          />
          {authError && <p className="error-text">{authError}</p>}
          <button type="submit">{isRegister ? 'Create account' : 'Login'}</button>
          <button type="button" className="ghost-btn" onClick={() => setIsRegister((prev) => !prev)}>
            {isRegister ? 'Already have an account? Login' : 'No account? Register'}
          </button>
        </form>
      </div>
    )
  }

  return (
    <div className="app-shell">
      {isMenuOpen && (
        <button
          className="menu-overlay"
          type="button"
          aria-label="Close menu"
          onClick={() => setIsMenuOpen(false)}
        />
      )}
      <aside className={isMenuOpen ? 'popup-menu open' : 'popup-menu'}>
        <div className="menu-head">
          <img src={currentUserPhoto || 'https://api.dicebear.com/9.x/initials/svg?seed=You'} alt="Me" />
          <div>
            <p className="name">{currentUser.displayName || currentUser.email}</p>
            <p className="sub">{currentUser.email}</p>
          </div>
        </div>
        <button
          className="menu-item"
          type="button"
          onClick={() => {
            setMenuPanel('profile')
            setIsMenuOpen(false)
          }}
        >
          My Profile
        </button>
        <button className="menu-item" type="button">
          Contacts
        </button>
        <button
          className="menu-item"
          type="button"
          onClick={() => {
            setMenuPanel('new-group')
            setIsMenuOpen(false)
          }}
        >
          New Group
        </button>
        <button
          className="menu-item"
          type="button"
          onClick={() => {
            setMenuPanel('calls')
            setIsMenuOpen(false)
            setStatus('Calls view opened. Pick a contact and start a call.')
          }}
        >
          Calls
        </button>
        <button
          className="menu-item"
          type="button"
          onClick={() => {
            setMenuPanel('settings')
            setIsMenuOpen(false)
          }}
        >
          Settings
        </button>
        <button
          className="menu-item"
          type="button"
          onClick={() => {
            setIsNightMode((prev) => !prev)
            setStatus(`Theme: ${isNightMode ? 'Day mode' : 'Night mode'}.`)
          }}
        >
          Night Mode
          <span className="night-dot" />
        </button>
        <label className="menu-item file-btn menu-label">
          Change profile photo
          <input type="file" accept="image/*" onChange={handleProfileImage} />
        </label>
        <button className="menu-item menu-danger" type="button" onClick={() => signOut(auth)}>
          Logout
        </button>
      </aside>
      <aside className="sidebar">
        <div className="sidebar-top">
          <button
            className="menu-toggle"
            type="button"
            aria-label="Open menu"
            onClick={() => setIsMenuOpen(true)}
          >
            <span />
            <span />
            <span />
          </button>
          <input className="sidebar-search" value="" readOnly placeholder="Search chats" />
        </div>
        <div className="contact-list">
          {sortedContacts.map((contact) => {
            const chatId =
              currentUser && contact.kind === 'group'
                ? `group__${getGroupIdFromContactId(contact.id)}`
                : currentUser
                  ? getChatId(currentUser.uid, contact.id)
                  : ''
            const summary = chatId ? chatSummaries[chatId] : undefined
            const preview =
              summary?.lastMessage ||
              (contact.kind === 'group'
                ? 'Group created. Start chatting...'
                : contact.kind === 'bot'
                  ? 'AI assistant'
                  : 'Say hello...')
            const showUnread =
              Boolean(summary?.lastMessage) &&
              summary?.lastSenderId &&
              currentUser &&
              summary.lastSenderId !== currentUser.uid &&
              contact.id !== activeContactId

            return (
              <button
                key={contact.id}
                className={contact.id === activeContactId ? 'contact active' : 'contact'}
                onClick={() => {
                  setActiveContactId(contact.id)
                  setIsMenuOpen(false)
                }}
              >
                <img src={contact.photoURL || 'https://api.dicebear.com/9.x/initials/svg?seed=user'} alt={contact.name} />
                <div className="contact-main">
                  <div className="contact-top">
                    <span className="contact-name">{contact.name}</span>
                    <span className="contact-date">{formatContactDate(summary?.updatedAt)}</span>
                  </div>
                  <div className="contact-bottom">
                    <span className="contact-preview">{preview}</span>
                    {showUnread && <span className="unread-badge">1</span>}
                  </div>
                </div>
              </button>
            )
          })}
        </div>
      </aside>

      <main className="chat-panel">
        <header className="chat-header">
          <div className="title-wrap">
            <img
              src={activeContact.photoURL || 'https://api.dicebear.com/9.x/initials/svg?seed=contact'}
              alt={activeContact.name}
            />
            <div>
              <h2>{activeContact.name}</h2>
              <p>
                {activeContact.isBot
                  ? 'AI assistant'
                  : activeContact.kind === 'group'
                    ? 'Group chat'
                    : 'Tap video call to test calling'}
              </p>
            </div>
          </div>
          {activeContact.kind === 'user' && (
            <div className="call-actions">
              <button type="button" onClick={startCall}>
                Start Call
              </button>
              <button type="button" className="ghost-btn" onClick={endCall}>
                End Call
              </button>
            </div>
          )}
        </header>

        {menuPanel !== 'none' && (
          <section className="feature-panel">
            <div className="feature-panel-head">
              <strong>
                {menuPanel === 'profile' && 'My Profile'}
                {menuPanel === 'settings' && 'Settings'}
                {menuPanel === 'calls' && 'Calls'}
                {menuPanel === 'new-group' && 'Create Group'}
              </strong>
              <button type="button" className="ghost-btn" onClick={() => setMenuPanel('none')}>
                Close
              </button>
            </div>

            {menuPanel === 'profile' && (
              <div className="feature-panel-body">
                {activeContact.kind === 'group' && activeGroup ? (
                  <form className="feature-panel-body group-form" onSubmit={handleSaveGroupProfile}>
                    <img
                      className="panel-avatar"
                      src={activeGroup.photoURL || 'https://api.dicebear.com/9.x/shapes/svg?seed=group'}
                      alt="Group"
                    />
                    <label>
                      Group name
                      <input
                        value={groupEditName}
                        onChange={(event) => setGroupEditName(event.target.value)}
                        placeholder="Group name"
                      />
                    </label>
                    <label className="file-btn panel-upload">
                      Change group photo
                      <input type="file" accept="image/*" onChange={handleGroupProfileImage} />
                    </label>
                    <button type="submit">Save Group Profile</button>
                    <button
                      type="button"
                      className="ghost-btn menu-danger"
                      onClick={handleDeleteGroup}
                    >
                      Delete Group
                    </button>
                  </form>
                ) : (
                  <>
                    <img
                      className="panel-avatar"
                      src={currentUserPhoto || 'https://api.dicebear.com/9.x/initials/svg?seed=You'}
                      alt="Profile"
                    />
                    <div>
                      <p className="name">{currentUser.displayName || currentUser.email}</p>
                      <p className="sub">{currentUser.email}</p>
                    </div>
                    <label className="file-btn panel-upload">
                      Change profile photo
                      <input type="file" accept="image/*" onChange={handleProfileImage} />
                    </label>
                  </>
                )}
              </div>
            )}

            {menuPanel === 'settings' && (
              <form className="feature-panel-body settings-form" onSubmit={handleDisplayNameSave}>
                <label>
                  Display name
                  <input
                    value={settingsDisplayName}
                    onChange={(event) => setSettingsDisplayName(event.target.value)}
                    placeholder="Your display name"
                  />
                </label>
                <button type="submit">Save Settings</button>
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => {
                    setIsNightMode((prev) => !prev)
                    setStatus(`Theme: ${isNightMode ? 'Day mode' : 'Night mode'}.`)
                  }}
                >
                  Toggle Night Mode
                </button>
              </form>
            )}

            {menuPanel === 'calls' && (
              <div className="feature-panel-body calls-panel">
                {nonBotContacts.length === 0 && <p>No contacts available yet.</p>}
                {nonBotContacts.map((contact) => (
                  <button
                    key={contact.id}
                    type="button"
                    className="contact"
                    onClick={() => {
                      setActiveContactId(contact.id)
                      setStatus(`Opened ${contact.name}. Press Start Call.`)
                      setMenuPanel('none')
                    }}
                  >
                    <img src={contact.photoURL || 'https://api.dicebear.com/9.x/initials/svg?seed=user'} alt={contact.name} />
                    <span>{contact.name}</span>
                  </button>
                ))}
              </div>
            )}

            {menuPanel === 'new-group' && (
              <form className="feature-panel-body group-form" onSubmit={handleCreateGroup}>
                <label>
                  Group name
                  <input
                    value={newGroupName}
                    onChange={(event) => setNewGroupName(event.target.value)}
                    placeholder="Class group"
                  />
                </label>
                <p className="sub">Pick members</p>
                <div className="group-member-list">
                  {users.length === 0 && <p className="sub">No other users found yet.</p>}
                  {users.map((user) => {
                    const checked = newGroupMembers.includes(user.uid)
                    return (
                      <label key={user.uid} className="group-member-item">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(event) => {
                            if (event.target.checked) {
                              setNewGroupMembers((prev) => [...prev, user.uid])
                            } else {
                              setNewGroupMembers((prev) => prev.filter((id) => id !== user.uid))
                            }
                          }}
                        />
                        <span>{user.displayName || user.email}</span>
                      </label>
                    )
                  })}
                </div>
                <button type="submit">Create Group</button>
              </form>
            )}
          </section>
        )}

        {Boolean(incomingOffer) && activeContact.kind === 'user' && (
          <div className="incoming-call">
            Incoming call from this user
            <button type="button" onClick={acceptCall}>
              Accept
            </button>
          </div>
        )}

        {(localStream || remoteStream) && (
          <section className="video-stage">
            <video ref={localVideoRef} playsInline autoPlay muted />
            <video ref={remoteVideoRef} playsInline autoPlay />
          </section>
        )}

        <section className="messages" ref={messagesRef}>
          {messages.map((message) => (
            <div key={message.id} className={message.senderId === currentUser.uid ? 'bubble mine' : 'bubble'}>
              {/*
                Keep bot label consistent even for old stored messages
                that were saved before the bot rename.
              */}
              {(() => {
                const isAiMessage = message.senderId === aiContact.id
                const senderName = isAiMessage ? aiContact.name : message.senderName
                const senderPhoto = isAiMessage
                  ? aiContact.photoURL || 'https://api.dicebear.com/9.x/initials/svg?seed=sender'
                  : message.senderPhoto || 'https://api.dicebear.com/9.x/initials/svg?seed=sender'

                return (
                  <div className="bubble-meta">
                    <img src={senderPhoto} alt={senderName} />
                    <span>{senderName}</span>
                    <span>{formatTime(message.createdAt)}</span>
                  </div>
                )
              })()}
              {message.text && <p>{message.text}</p>}
              {message.imageUrl && <img src={message.imageUrl} className="chat-image" alt="Shared" />}
            </div>
          ))}
        </section>

        <form className="composer" onSubmit={(event) => handleSend(event)}>
          <button type="button" className="ghost-btn" onClick={() => chatImageInputRef.current?.click()}>
            Upload Photo
          </button>
          <input
            type="file"
            accept="image/*"
            ref={chatImageInputRef}
            onChange={handleChatImagePick}
            style={{ display: 'none' }}
          />
          <input value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="Write a message..." />
          <button type="submit">Send</button>
        </form>
        {status && <p className="status-line">{status}</p>}
      </main>
    </div>
  )
}

export default App
